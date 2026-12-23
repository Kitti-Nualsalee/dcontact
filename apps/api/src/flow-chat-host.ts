/**
 * #1201: runs a published flow for a chat (web chat, LINE) before the work reaches a queue (ADR-042).
 *
 * - The interpreter (`@d-contact/flow-engine`) is pure; this host loads what it reads (business hours,
 *   queue status), keeps its state in `flow_runs` and carries out its effects in the caller's tenant
 *   transaction, so a message, a hand-over and the new run state commit together or not at all.
 * - While the flow runs, the work is an interaction `QUEUED` with no queue: no router offers it. The flow
 *   hands it over by giving it a queue, or finishes it (`COMPLETED`, resolved by automation).
 * - A run that fails is handed to the entry point's own queue, so a customer is never left without an
 *   answer because of a broken flow.
 * - Lock order: the entry (web chat session row or LINE user lock) comes first, always; every path that
 *   locks a run holds it (`lockEntry`). After it the run, the interaction and the conversation may be
 *   taken in any order: the entry lock serialises the writers of one piece of work.
 * - Sensitive variables are masked in the stored state once the run ends; runs are deleted 30 days after
 *   they ended (`purgeEndedRuns`).
 */
import { Prisma } from '@d-contact/db';
import {
  attachedData,
  isTerminal,
  maskSensitive,
  nextWakeAt,
  startRun,
  step,
  type CompiledFlowV1,
  type FlowEnvironment,
  type FlowEvent,
  type FlowLanguage,
  type FlowRunState,
  type FlowStepResult,
  type FlowEffect,
  type FlowScalar,
  type ParticipantRequestV1,
  type QueueStatusSnapshot,
  type SimulatorScript,
  PARTICIPANT_PROTOCOL,
  simulateParticipant,
} from '@d-contact/flow-engine';
import { redactText, redactValues } from './flow-automation-redact.js';
import {
  completeChatInFlow,
  isWebchatQueueStaffed,
  loadFlowBusinessHours,
  routeChatFromFlow,
  WEBCHAT_MAX_WAITING,
  webchatQueueStatus,
} from '@d-contact/router';
import type { FlowEntryKind } from './flow-authoring.js';

/** #1331 the purpose a bot step serves, as Contact Governance names it (ADR-027) */
const BOT_PURPOSE = 'SERVICE';
const CHAT_CHANNELS = ['WEBCHAT', 'LINE', 'FACEBOOK', 'WHATSAPP'] as const;
const isChatChannel = (channel: string): channel is (typeof CHAT_CHANNELS)[number] =>
  (CHAT_CHANNELS as readonly string[]).includes(channel);

type Tx = Prisma.TransactionClient;

export interface BoundFlow {
  flowId: string;
  versionId: string;
  compiled: CompiledFlowV1;
}

export interface FlowChatStart {
  tenantId: string;
  interactionId: string;
  channel: 'WEBCHAT' | 'LINE';
  entryKind: FlowEntryKind;
  entryId: string;
  language: FlowLanguage;
  customerName: string | null;
}

export interface FlowHostOutcome {
  /** the flow handed the work to a queue: a round should offer it now */
  queued: boolean;
  /** the flow finished the work itself */
  closed: boolean;
}

export interface FlowChatMessage {
  tenantId: string;
  conversationId: string;
  channelAccountId: string;
  interactionId: string;
  text: string;
  quickReplies: { id: string; label: string }[] | null;
  /** #1331 BOT when an automation participant wrote it; otherwise the flow did (SYSTEM) */
  sender: 'SYSTEM' | 'BOT';
  /** LINE: the row is the outbox a worker sends from */
  outbox: boolean;
  now: Date;
}

export interface FlowChatHostDeps {
  now: () => Date;
  /** writes a flow message to the conversation (`appendChatMessage` with sender SYSTEM) */
  say: (tx: Tx, message: FlowChatMessage) => Promise<void>;
  /** writes what goes with a chat that ended (session, system line, conversation) */
  closed: (tx: Tx, tenantId: string, interactionId: string, now: Date) => Promise<void>;
  /** #1331 a request was written to the outbox; the worker should look soon (after the commit) */
  outbound?: (tenantId: string) => void;
  /** #1331 4c the URL an outside participant behind this endpoint sends a late reply to */
  replyUrl?: (tenantId: string, connectionId: string) => string | null;
}

interface RunRow {
  id: string;
  interaction_id: string;
  flow_id: string;
  flow_version_id: string;
  entry_kind: FlowEntryKind;
  entry_id: string;
  state: FlowRunState;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export class FlowChatHost {
  constructor(private readonly deps: FlowChatHostDeps) {}

  /** The published flow an entry point is bound to; null = the work goes straight to its queue. */
  async boundFlow(
    tx: Tx,
    tenantId: string,
    kind: FlowEntryKind,
    entryId: string,
  ): Promise<BoundFlow | null> {
    const entry =
      kind === 'WEBCHAT_WIDGET'
        ? await tx.webchatWidget.findFirst({
            where: { tenantId, id: entryId },
            select: { flowId: true },
          })
        : await tx.lineChannel.findFirst({
            where: { tenantId, id: entryId },
            select: { flowId: true },
          });
    if (!entry?.flowId) return null;
    const flow = await tx.flow.findFirst({
      where: { tenantId, id: entry.flowId },
      select: { publishedVersionId: true },
    });
    if (!flow?.publishedVersionId) return null;
    const version = await tx.flowVersion.findFirst({
      where: { tenantId, id: flow.publishedVersionId },
      select: { compiled: true },
    });
    if (!version?.compiled) return null;
    return {
      flowId: entry.flowId,
      versionId: flow.publishedVersionId,
      compiled: version.compiled as unknown as CompiledFlowV1,
    };
  }

  /** Starts the flow for a new piece of work; the caller has just stored the customer's first message. */
  async start(tx: Tx, input: FlowChatStart, bound: BoundFlow): Promise<FlowHostOutcome> {
    const env = await this.environment(tx, input.tenantId, bound.compiled);
    const result = startRun(
      bound.compiled,
      {
        language: input.language,
        system: {
          channel: input.channel,
          entryPointId: input.entryId,
          customerName: input.customerName,
        },
      },
      env,
    );
    const [row] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO flow_runs (tenant_id, interaction_id, flow_id, flow_version_id, entry_kind, entry_id,
        status, state)
      VALUES (${input.tenantId}::uuid, ${input.interactionId}::uuid, ${bound.flowId}::uuid,
        ${bound.versionId}::uuid, ${input.entryKind}, ${input.entryId}::uuid, 'RUNNING',
        ${JSON.stringify(result.run)}::jsonb)
      RETURNING id`);
    const run: RunRow = {
      id: row!.id,
      interaction_id: input.interactionId,
      flow_id: bound.flowId,
      flow_version_id: bound.versionId,
      entry_kind: input.entryKind,
      entry_id: input.entryId,
      state: result.run,
    };
    return this.apply(tx, input.tenantId, run, bound.compiled, result, env);
  }

  /** The open run of a piece of work, locked; null when it has none or it already finished. */
  async lockOpenRun(tx: Tx, tenantId: string, interactionId: string): Promise<RunRow | null> {
    const [row] = await tx.$queryRaw<RunRow[]>(Prisma.sql`
      SELECT id, interaction_id, flow_id, flow_version_id, entry_kind, entry_id, state FROM flow_runs
      WHERE tenant_id = ${tenantId}::uuid AND interaction_id = ${interactionId}::uuid
        AND ended_at IS NULL
      FOR NO KEY UPDATE`);
    return row ?? null;
  }

  /** A customer message while the work is in the flow. Null when the work is not in a flow. */
  async input(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    message: { inputId: string; text: string; optionId?: string },
  ): Promise<FlowHostOutcome | null> {
    const run = await this.lockOpenRun(tx, tenantId, interactionId);
    if (!run) return null;
    return this.deliver(tx, tenantId, run, {
      type: 'input',
      inputId: message.inputId,
      text: message.text,
      ...(message.optionId ? { optionId: message.optionId } : {}),
    });
  }

  /** The customer left or ended the chat while it was in the flow; the caller ends the work. */
  async abandon(tx: Tx, tenantId: string, run: RunRow): Promise<void> {
    await this.deliver(tx, tenantId, run, { type: 'abandon' });
  }

  /** Chat runs whose prompt timed out, oldest first. */
  async due(
    tx: Tx,
    tenantId: string,
    limit = 50,
  ): Promise<{ id: string; interactionId: string }[]> {
    const rows = await tx.$queryRaw<{ id: string; interaction_id: string }[]>(Prisma.sql`
      SELECT id, interaction_id FROM flow_runs
      WHERE tenant_id = ${tenantId}::uuid AND wake_at IS NOT NULL
        AND entry_kind <> 'VOICE_DESTINATION' -- calls belong to their telephony node
        AND wake_at <= ${this.deps.now().toISOString()}::timestamptz
      ORDER BY wake_at, id LIMIT ${limit}`);
    return rows.map((row) => ({ id: row.id, interactionId: row.interaction_id }));
  }

  /**
   * Takes the entry lock of a piece of work, the one a customer message takes first: the web chat
   * session row, or the LINE user's advisory lock. Call before `timer`.
   */
  async lockEntry(tx: Tx, tenantId: string, interactionId: string): Promise<void> {
    await lockFlowEntry(tx, tenantId, interactionId);
  }

  /** Delivers a timer to a run whose wait timed out; the caller holds the entry lock. */
  async timer(tx: Tx, tenantId: string, interactionId: string): Promise<FlowHostOutcome | null> {
    const run = await this.lockOpenRun(tx, tenantId, interactionId);
    const wait = run?.state.wait;
    // INPUT (a prompt), PARTICIPANT (#1331 a bot) and CALL (#1331 an outside call) have a deadline
    if (!run || !wait || !('expiresAt' in wait)) return null;
    return this.deliver(tx, tenantId, run, { type: 'timer', token: wait.token });
  }

  /**
   * #1331 the answer to a request the worker sent (a participant's reply, an error, an outside call's
   * result). The caller holds the entry lock. Null when the work has no open run any more.
   */
  async external(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    event: Extract<FlowEvent, { type: 'participant.reply' | 'participant.error' | 'http.result' }>,
  ): Promise<FlowHostOutcome | null> {
    const run = await this.lockOpenRun(tx, tenantId, interactionId);
    if (!run) return null;
    return this.deliver(tx, tenantId, run, event);
  }

  private async deliver(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    event: FlowEvent,
  ): Promise<FlowHostOutcome> {
    const version = await tx.flowVersion.findFirstOrThrow({
      where: { tenantId, id: run.flow_version_id },
      select: { compiled: true },
    });
    const compiled = version.compiled as unknown as CompiledFlowV1;
    const env = await this.environment(tx, tenantId, compiled);
    const result = step(compiled, run.state, event, env);
    if (result.ignored) return { queued: false, closed: false };
    return this.apply(tx, tenantId, run, compiled, result, env);
  }

  /** What the engine reads: the business-hours schedules and queue numbers the flow refers to. */
  private async environment(
    tx: Tx,
    tenantId: string,
    compiled: CompiledFlowV1,
  ): Promise<FlowEnvironment> {
    const now = this.deps.now();
    const businessHours = await loadFlowBusinessHours(
      tx,
      tenantId,
      compiled.references.businessHoursIds,
    );
    const queueStatus: Record<string, QueueStatusSnapshot> = {};
    for (const node of Object.values(compiled.nodes)) {
      const config = record(node.config);
      if (node.type !== 'CONDITION' || config.kind !== 'QUEUE_STATUS') continue;
      const queueId = String(config.queueId).toLowerCase();
      if (!queueStatus[queueId])
        queueStatus[queueId] = await webchatQueueStatus(tx, tenantId, queueId, now);
    }
    return { now, businessHours, queueStatus };
  }

  /**
   * A queue the flow may hand the chat to: active and, for web chat, with an Agent signed in and room to
   * wait — the checks a chat without a flow meets when it opens. A web visitor is never left waiting in a
   * queue nobody answers; the flow takes its `failed` exit instead. A LINE customer waits anyway, as today.
   */
  private async usableQueue(
    tx: Tx,
    tenantId: string,
    queueId: string | undefined,
    channel: string,
  ) {
    if (!queueId) return null;
    const queue = await tx.queue.findFirst({
      where: { tenantId, id: queueId, isActive: true },
      select: { id: true },
    });
    if (!queue) return null;
    if (channel !== 'WEBCHAT') return queue.id;
    if (!(await isWebchatQueueStaffed(tx, tenantId, queue.id))) return null;
    const waiting = await tx.interaction.count({
      where: {
        tenantId,
        channel: 'WEBCHAT',
        queueId: queue.id,
        state: { in: ['QUEUED', 'ASSIGNED'] },
      },
    });
    return waiting < WEBCHAT_MAX_WAITING ? queue.id : null;
  }

  /** Carries out the effects in order, then stores the run. */
  private async apply(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    compiled: CompiledFlowV1,
    first: FlowStepResult,
    env: FlowEnvironment,
  ): Promise<FlowHostOutcome> {
    const outcome: FlowHostOutcome = { queued: false, closed: false };
    let state = first.run;
    const pending = [...first.effects];
    const interaction = await tx.interaction.findFirstOrThrow({
      where: { tenantId, id: run.interaction_id },
      select: {
        channel: true,
        conversationId: true,
        conversation: { select: { channelAccountId: true } },
      },
    });
    const flowInfo = (extra: Record<string, Prisma.InputJsonValue | null> = {}) =>
      ({
        flowId: run.flow_id,
        versionId: run.flow_version_id,
        runId: run.id,
        ...extra,
      }) as Prisma.InputJsonObject;
    while (pending.length) {
      const effect = pending.shift()!;
      if (effect.type === 'message') {
        if (!interaction.conversationId || !interaction.conversation) continue;
        await this.deps.say(tx, {
          tenantId,
          conversationId: interaction.conversationId,
          channelAccountId: interaction.conversation.channelAccountId,
          interactionId: run.interaction_id,
          text: effect.text,
          quickReplies: effect.quickReplies?.length
            ? effect.quickReplies.map((reply) => ({ id: reply.optionId, label: reply.label }))
            : null,
          sender: effect.sender ?? 'SYSTEM',
          outbox: interaction.channel === 'LINE',
          now: env.now,
        });
      } else if (effect.type === 'enqueue') {
        const queueId =
          (await this.usableQueue(tx, tenantId, effect.queueId, interaction.channel)) ??
          (await this.usableQueue(tx, tenantId, effect.fallbackQueueId, interaction.channel));
        const routed =
          queueId !== null &&
          (await routeChatFromFlow(tx, {
            tenantId,
            interactionId: run.interaction_id,
            queueId,
            now: env.now,
            flow: flowInfo({ attached: effect.attached as unknown as Prisma.InputJsonObject }),
          }));
        if (routed) outcome.queued = true;
        const next = step(
          compiled,
          state,
          {
            type: 'enqueue.result',
            token: effect.token,
            ok: routed,
            ...(routed ? { queueId: queueId! } : {}),
          },
          env,
        );
        state = next.run;
        pending.push(...next.effects);
      } else if (effect.type === 'participant.send' || effect.type === 'http.call') {
        const answer =
          effect.type === 'participant.send'
            ? await this.participantSend(tx, tenantId, run, state, interaction.channel, effect)
            : await this.httpCall(tx, tenantId, run, interaction.channel, effect);
        if (answer) {
          const next = step(compiled, state, answer, env);
          state = next.run;
          pending.push(...next.effects);
        }
      } else if (effect.type === 'close') {
        const done = await completeChatInFlow(tx, {
          tenantId,
          interactionId: run.interaction_id,
          now: env.now,
          flow: flowInfo({
            attached: attachedData(compiled, state) as unknown as Prisma.InputJsonObject,
          }),
        });
        if (done) {
          await this.deps.closed(tx, tenantId, run.interaction_id, env.now);
          outcome.closed = true;
        }
      }
    }
    // a broken flow must not strand the customer: the work goes to the entry point's own queue
    if (state.status === 'FAILED' && !outcome.queued && !outcome.closed) {
      const fallback = await this.entryQueue(tx, tenantId, run.entry_kind, run.entry_id);
      if (
        fallback &&
        (await routeChatFromFlow(tx, {
          tenantId,
          interactionId: run.interaction_id,
          queueId: fallback,
          now: env.now,
          flow: flowInfo({
            attached: attachedData(compiled, state) as unknown as Prisma.InputJsonObject,
            failed: state.outcome?.kind === 'FAILED' ? state.outcome.reason : 'FAILED',
          }),
        }))
      )
        outcome.queued = true;
    }
    await this.closeSessions(tx, tenantId, run.id, state, env.now);
    const terminal = isTerminal(state);
    const wakeAt = terminal ? null : nextWakeAt(state);
    // what the customer typed into a sensitive variable is not kept once the flow no longer needs it
    if (terminal) state = { ...state, vars: maskSensitive(compiled, state) };
    await tx.$executeRaw(Prisma.sql`
      UPDATE flow_runs SET state = ${JSON.stringify(state)}::jsonb, status = ${state.status},
        outcome = ${state.outcome?.kind ?? null},
        wake_at = ${wakeAt ? wakeAt.toISOString() : null}::timestamptz,
        ended_at = ${terminal ? env.now.toISOString() : null}::timestamptz,
        updated_at = ${env.now.toISOString()}::timestamptz
      WHERE tenant_id = ${tenantId}::uuid AND id = ${run.id}::uuid`);
    return outcome;
  }

  /**
   * Hands an open run's work to the entry point's own queue without running the flow: used when flows were
   * switched off with chats still in one, and for a run whose timer keeps failing. The caller holds the
   * entry lock. Returns whether the work was handed over.
   */
  async release(tx: Tx, tenantId: string, interactionId: string, reason: string): Promise<boolean> {
    return releaseFlowRun(tx, tenantId, interactionId, reason, this.deps.now());
  }

  /**
   * #1331 whether Contact Governance restricts the customer of this chat from automated handling
   * (ADR-042 §10). A read, not `authorizeAndReserve`: the customer started the conversation, so
   * there is no contact to reserve, no consent to require and nothing to log as an outbound decision.
   * It looks at the contact linked to the work, or else to its conversation, which a chat has only once
   * Customer 360 linked it (in practice a LINE conversation linked before), so an anonymous visitor has
   * nothing to check. A contact merged into another is checked with the one it was merged into too.
   * Used before a bot session or turn and before an API step sends the customer's variables out.
   * The match follows the governance service for a contact without a known identity: a restriction
   * on this contact or the whole tenant, not scoped to one identity, on any channel or this one,
   * any purpose or SERVICE. Kinds counted: those about processing (CONSENT_REVOKED, OBJECTION,
   * REGULATORY) and INBOUND_SAFETY, which sends the customer to a person rather than a bot. DNC is
   * left out: ADR-027 §8 keeps outbound do-not-call off conversations the customer starts. A SERVICE
   * consent for this channel that was withdrawn also counts.
   */
  private async restricted(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    channel: string,
  ): Promise<boolean> {
    if (!isChatChannel(channel)) return false;
    const contactIds = await this.customerContacts(tx, tenantId, interactionId);
    if (contactIds.length === 0) return false;
    const now = this.deps.now();
    const restriction = await tx.cgRestriction.findFirst({
      where: {
        tenantId,
        type: { in: ['CONSENT_REVOKED', 'OBJECTION', 'REGULATORY', 'INBOUND_SAFETY'] },
        identityId: null,
        startsAt: { lte: now },
        AND: [
          { OR: [{ contactId: null }, { contactId: { in: contactIds } }] },
          { OR: [{ channel: null }, { channel }] },
          { OR: [{ purpose: null }, { purpose: BOT_PURPOSE }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
      select: { id: true },
    });
    if (restriction) return true;
    for (const contactId of contactIds) {
      const consent = await tx.cgConsent.findFirst({
        where: { tenantId, contactId, identityId: null, purpose: BOT_PURPOSE, channel },
        orderBy: { createdAt: 'desc' },
        select: { status: true },
      });
      if (consent?.status === 'REVOKED') return true;
    }
    return false;
  }

  /**
   * #1331 the contacts the customer of a chat is known as: the one linked to the work or its
   * conversation (a LINE conversation keeps it when the work did not take it over), the one it was
   * merged into (Customer 360 identity head) and the ones merged into it.
   */
  private async customerContacts(
    tx: Tx,
    tenantId: string,
    interactionId: string,
  ): Promise<string[]> {
    const interaction = await tx.interaction.findFirst({
      where: { tenantId, id: interactionId },
      select: { contactId: true, conversation: { select: { contactId: true } } },
    });
    const contactId = interaction?.contactId ?? interaction?.conversation?.contactId;
    if (!contactId) return [];
    const head = await tx.c360IdentityHead.findUnique({
      where: { tenantId_contactId: { tenantId, contactId } },
      select: { canonicalContactId: true },
    });
    // the contacts merged into this one keep their own restrictions and consents (one hop: a merge
    // re-points the chain, so a canonical contact is always active)
    const merged = await tx.c360IdentityHead.findMany({
      where: { tenantId, canonicalContactId: contactId, state: { not: 'ACTIVE' } },
      select: { contactId: true },
    });
    return [
      ...new Set([
        contactId,
        ...(head ? [head.canonicalContactId] : []),
        ...merged.map((row) => row.contactId),
      ]),
    ];
  }

  /**
   * #1331 one request of `dc.participant.v1`. A SIMULATOR answers here, in the same transaction; an
   * outside participant's request goes to the outbox for the worker. Returns the event to give the flow
   * now, or null when the answer comes later (or none is needed).
   */
  private async participantSend(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    state: FlowRunState,
    channel: string,
    effect: Extract<FlowEffect, { type: 'participant.send' }>,
  ): Promise<FlowEvent | null> {
    const refused = (): FlowEvent | null =>
      effect.token ? { type: 'participant.error', token: effect.token, error: 'REFUSED' } : null;
    const participant = await tx.automationParticipant.findFirst({
      where: { tenantId, id: effect.participantId },
      select: {
        id: true,
        kind: true,
        script: true,
        redact: true,
        enabled: true,
        monthlySessionLimit: true,
        connectionId: true,
        connection: { select: { enabled: true } },
      },
    });
    let sessionId: string | null = null;
    if (effect.event === 'start') {
      const usable =
        participant?.enabled &&
        // a voice bot takes calls only (#1365); publishing refuses it in a chat flow already
        participant.kind !== 'VOICE_SIP' &&
        (participant.kind === 'SIMULATOR' || participant.connection?.enabled === true);
      if (!usable) return refused();
      // ADR-042 §10: a customer Contact Governance restricts is not handed to a participant at all
      if (await this.restricted(tx, tenantId, run.interaction_id, channel))
        return effect.token
          ? { type: 'participant.error', token: effect.token, error: 'RESTRICTED' }
          : null;
      if (participant.monthlySessionLimit !== null) {
        // the count and the new row are not serialised across chats: a busy month may go a few over
        const now = this.deps.now();
        const used = await tx.automationSession.count({
          where: {
            tenantId,
            participantId: participant.id,
            startedAt: { gte: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) },
          },
        });
        if (used >= participant.monthlySessionLimit) return refused();
      }
      const [row] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO automation_sessions (tenant_id, participant_id, run_id, interaction_id, session_key)
        VALUES (${tenantId}::uuid, ${participant.id}::uuid, ${run.id}::uuid,
          ${run.interaction_id}::uuid, ${effect.sessionKey})
        ON CONFLICT (tenant_id, run_id, session_key) DO UPDATE SET session_key = EXCLUDED.session_key
        RETURNING id`);
      sessionId = row!.id;
    } else {
      const session = await tx.automationSession.findFirst({
        where: { tenantId, runId: run.id, sessionKey: effect.sessionKey },
        select: { id: true },
      });
      sessionId = session?.id ?? null;
    }
    // a session that never started (refused) has nothing to end
    if (!participant || !sessionId) return effect.event === 'end' ? null : refused();
    // switched off by an Admin: a session it had started stops at once and the flow takes `failed`
    if (!participant.enabled && effect.event !== 'end')
      return effect.token
        ? { type: 'participant.error', token: effect.token, error: 'UNAVAILABLE' }
        : null;
    // restricted while the session ran: the next turn is not sent and the flow takes `failed`
    if (
      effect.event !== 'end' &&
      effect.event !== 'start' &&
      (await this.restricted(tx, tenantId, run.interaction_id, channel))
    )
      return effect.token
        ? { type: 'participant.error', token: effect.token, error: 'RESTRICTED' }
        : null;
    if (effect.event !== 'end')
      await tx.automationSession.updateMany({
        where: { tenantId, id: sessionId, turns: { lt: effect.turn } },
        data: { turns: effect.turn },
      });

    const outside = participant.kind === 'EXTERNAL_HTTP';
    const clean = (text: string) => (outside ? redactText(text, participant.redact) : text);
    const request: ParticipantRequestV1 = {
      protocol: PARTICIPANT_PROTOCOL,
      sessionId,
      interactionId: run.interaction_id,
      channel,
      turn: effect.turn,
      event: effect.event,
      language: state.language,
      ...(effect.inputs
        ? {
            inputs: outside
              ? redactValues(effect.inputs as Record<string, FlowScalar>, participant.redact)
              : effect.inputs,
          }
        : {}),
      ...(effect.text !== undefined ? { message: { type: 'text', text: clean(effect.text) } } : {}),
      ...(effect.reason ? { reason: effect.reason } : {}),
      deadlineMs: effect.deadlineMs,
      ...(() => {
        const url =
          outside && participant.connectionId
            ? this.deps.replyUrl?.(tenantId, participant.connectionId)
            : null;
        return url ? { replyUrl: url } : {};
      })(),
    };

    if (!outside) {
      const reply = simulateParticipant(participant.script as unknown as SimulatorScript, request);
      return reply && effect.token
        ? { type: 'participant.reply', token: effect.token, reply }
        : null;
    }
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO flow_outbound_requests (tenant_id, run_id, interaction_id, kind, token, session_id,
        turn, participant_id, payload)
      VALUES (${tenantId}::uuid, ${run.id}::uuid, ${run.interaction_id}::uuid, 'PARTICIPANT',
        ${effect.token}, ${sessionId}::uuid, ${effect.turn}, ${participant.id}::uuid,
        ${JSON.stringify(request)}::jsonb)
      ON CONFLICT (tenant_id, session_id, turn) WHERE session_id IS NOT NULL DO NOTHING`);
    this.deps.outbound?.(tenantId);
    return null;
  }

  /** #1331 an API node's call goes to the outbox; an unknown or switched-off endpoint fails at once. */
  private async httpCall(
    tx: Tx,
    tenantId: string,
    run: RunRow,
    channel: string,
    effect: Extract<FlowEffect, { type: 'http.call' }>,
  ): Promise<FlowEvent | null> {
    // ADR-042 §10: the step's variables are the customer's, so a restricted customer's are not sent out
    if (await this.restricted(tx, tenantId, run.interaction_id, channel))
      return { type: 'http.result', token: effect.token, ok: false, error: 'RESTRICTED' };
    const connection = await tx.flowConnection.findFirst({
      where: { tenantId, id: effect.connectionId, enabled: true },
      select: { id: true },
    });
    if (!connection) return { type: 'http.result', token: effect.token, ok: false };
    const payload = {
      method: effect.method,
      path: effect.path,
      ...(effect.body ? { body: effect.body } : {}),
      timeoutMs: effect.timeoutMs,
      retries: effect.retries,
      // with the run, a stable key the endpoint can use to drop a repeated call
      idempotencyKey: `${run.id}:${effect.token}`,
    };
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO flow_outbound_requests (tenant_id, run_id, interaction_id, kind, token, connection_id,
        payload)
      VALUES (${tenantId}::uuid, ${run.id}::uuid, ${run.interaction_id}::uuid, 'HTTP', ${effect.token},
        ${connection.id}::uuid, ${JSON.stringify(payload)}::jsonb)`);
    this.deps.outbound?.(tenantId);
    return null;
  }

  /**
   * #1331 a session is over once the run no longer waits on it: its status is the exit the BOT node took
   * (or ENDED when the customer left or the run stopped there).
   */
  private async closeSessions(
    tx: Tx,
    tenantId: string,
    runId: string,
    state: FlowRunState,
    now: Date,
  ): Promise<void> {
    const open = await tx.automationSession.findMany({
      where: { tenantId, runId, status: 'OPEN' },
      select: { id: true, sessionKey: true },
    });
    for (const session of open) {
      if (state.wait?.kind === 'PARTICIPANT' && state.wait.sessionKey === session.sessionKey)
        continue;
      const nodeId = session.sessionKey.split('.')[0];
      const exit = [...state.trace]
        .reverse()
        .find(
          (entry) =>
            entry.nodeId === nodeId &&
            ['resolved', 'handoff', 'failed', 'timeout'].includes(entry.port ?? ''),
        );
      const status = exit ? exit.port!.toUpperCase() : 'ENDED';
      await tx.automationSession.updateMany({
        where: { tenantId, id: session.id, status: 'OPEN' },
        data: {
          status,
          endedAt: now,
          ...(status === 'HANDOFF' && state.handoff?.reason
            ? { handoffReason: state.handoff.reason.slice(0, 100) }
            : {}),
        },
      });
    }
  }

  private async entryQueue(tx: Tx, tenantId: string, kind: FlowEntryKind, entryId: string) {
    return entryQueueOf(tx, tenantId, kind, entryId);
  }
}

async function entryQueueOf(tx: Tx, tenantId: string, kind: FlowEntryKind, entryId: string) {
  const entry =
    kind === 'WEBCHAT_WIDGET'
      ? await tx.webchatWidget.findFirst({
          where: { tenantId, id: entryId },
          select: { queueId: true },
        })
      : await tx.lineChannel.findFirst({
          where: { tenantId, id: entryId },
          select: { queueId: true },
        });
  return entry?.queueId ?? null;
}

/** See `FlowChatHost.release`; usable without a host (flows switched off). */
export async function releaseFlowRun(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  reason: string,
  now: Date,
): Promise<boolean> {
  const [run] = await tx.$queryRaw<
    {
      id: string;
      flow_id: string;
      flow_version_id: string;
      entry_kind: FlowEntryKind;
      entry_id: string;
    }[]
  >(Prisma.sql`
    SELECT id, flow_id, flow_version_id, entry_kind, entry_id FROM flow_runs
    WHERE tenant_id = ${tenantId}::uuid AND interaction_id = ${interactionId}::uuid AND ended_at IS NULL
    FOR NO KEY UPDATE`);
  if (!run) return false;
  const queueId = await entryQueueOf(tx, tenantId, run.entry_kind, run.entry_id);
  const routed =
    queueId !== null &&
    (await routeChatFromFlow(tx, {
      tenantId,
      interactionId,
      queueId,
      now,
      flow: { flowId: run.flow_id, versionId: run.flow_version_id, runId: run.id, failed: reason },
    }));
  // the run ends either way: nothing will drive it again
  await tx.$executeRaw(Prisma.sql`
    UPDATE flow_runs SET status = 'FAILED', outcome = 'FAILED', wake_at = NULL,
      ended_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz,
      state = jsonb_set(
        jsonb_set(jsonb_set(state, '{status}', '"FAILED"'), '{vars}', '{}'::jsonb),
        '{outcome}',
        jsonb_build_object('kind', 'FAILED', 'nodeId', state->'nodeId', 'reason', ${reason}::text))
    WHERE tenant_id = ${tenantId}::uuid AND id = ${run.id}::uuid`);
  // #1331 a bot session of the run ends with it; a request still waiting is not sent (its token is gone)
  await tx.$executeRaw(Prisma.sql`
    UPDATE automation_sessions SET status = 'ENDED', ended_at = ${now.toISOString()}::timestamptz
    WHERE tenant_id = ${tenantId}::uuid AND run_id = ${run.id}::uuid AND status = 'OPEN'`);
  return routed;
}

/** Open chat runs whose work waits in a flow, oldest first (to release them when flows are off). */
export async function openFlowRuns(tx: Tx, tenantId: string, limit = 50): Promise<string[]> {
  const rows = await tx.$queryRaw<{ interaction_id: string }[]>(Prisma.sql`
    SELECT interaction_id FROM flow_runs
    WHERE tenant_id = ${tenantId}::uuid AND ended_at IS NULL AND entry_kind <> 'VOICE_DESTINATION'
    ORDER BY created_at, id LIMIT ${limit}`);
  return rows.map((row) => row.interaction_id);
}

/** Lock taken first by every writer of a piece of work in a flow; see `FlowChatHost.lockEntry`. */
export async function lockFlowEntry(
  tx: Tx,
  tenantId: string,
  interactionId: string,
): Promise<void> {
  const interaction = await tx.interaction.findFirst({
    where: { tenantId, id: interactionId },
    select: { metadata: true },
  });
  const metadata = record(interaction?.metadata);
  const webchat = record(metadata.webchat);
  const line = record(metadata.line);
  if (typeof webchat.sessionId === 'string')
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM webchat_sessions
      WHERE tenant_id = ${tenantId}::uuid AND id = ${webchat.sessionId}::uuid FOR NO KEY UPDATE`);
  else if (typeof line.channelId === 'string' && typeof line.userId === 'string')
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:line-user:${tenantId}:${line.channelId}:${line.userId}`}, 0))`,
    );
}

/** Whether a piece of work has a run that has not ended (read without a lock). */
export async function hasOpenFlowRun(tx: Tx, tenantId: string, interactionId: string) {
  const [row] = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM flow_runs
    WHERE tenant_id = ${tenantId}::uuid AND interaction_id = ${interactionId}::uuid AND ended_at IS NULL`);
  return (row?.n ?? 0) > 0;
}

/** Deletes runs that ended more than 30 days ago (ADR-042 §2). */
export async function purgeEndedRuns(tx: Tx, tenantId: string, now: Date, limit = 500) {
  return tx.$executeRaw(Prisma.sql`
    DELETE FROM flow_runs WHERE tenant_id = ${tenantId}::uuid AND id IN (
      SELECT id FROM flow_runs WHERE tenant_id = ${tenantId}::uuid
        AND ended_at < ${new Date(now.getTime() - 30 * 86_400_000).toISOString()}::timestamptz
      LIMIT ${limit})`);
}
