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
  MASKED,
  attachedData,
  isTerminal,
  nextWakeAt,
  startRun,
  step,
  type BusinessHoursSchedule,
  type CompiledFlowV1,
  type FlowEnvironment,
  type FlowEvent,
  type FlowLanguage,
  type FlowRunState,
  type FlowStepResult,
  type QueueStatusSnapshot,
  type WeeklyWindow,
} from '@d-contact/flow-engine';
import {
  completeChatInFlow,
  isWebchatQueueStaffed,
  routeChatFromFlow,
  WEBCHAT_MAX_WAITING,
  webchatQueueStatus,
} from '@d-contact/router';
import { closuresForEvaluation } from './business-hours-settings.js';
import type { FlowEntryKind } from './flow-authoring.js';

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

  /** Runs whose prompt timed out, oldest first. */
  async due(
    tx: Tx,
    tenantId: string,
    limit = 50,
  ): Promise<{ id: string; interactionId: string }[]> {
    const rows = await tx.$queryRaw<{ id: string; interaction_id: string }[]>(Prisma.sql`
      SELECT id, interaction_id FROM flow_runs
      WHERE tenant_id = ${tenantId}::uuid AND wake_at IS NOT NULL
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

  /** Delivers a timer to a run whose prompt timed out; the caller holds the entry lock. */
  async timer(tx: Tx, tenantId: string, interactionId: string): Promise<FlowHostOutcome | null> {
    const run = await this.lockOpenRun(tx, tenantId, interactionId);
    if (!run || run.state.wait?.kind !== 'INPUT') return null;
    return this.deliver(tx, tenantId, run, { type: 'timer', token: run.state.wait.token });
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
    const businessHours: Record<string, BusinessHoursSchedule> = {};
    const ids = compiled.references.businessHoursIds;
    if (ids.length) {
      // a schedule switched back to DRAFT is not read: the condition fails and the fallback runs
      const rows = await tx.businessHours.findMany({
        where: { tenantId, id: { in: [...ids] }, status: 'ACTIVE' },
        select: {
          id: true,
          timezone: true,
          weekly: true,
          // #1214: the closures the schedule observes close it on top of the weekly windows
          closureSet: { select: { closures: true } },
        },
      });
      for (const row of rows)
        businessHours[row.id.toLowerCase()] = {
          timezone: row.timezone,
          weekly: (Array.isArray(row.weekly) ? row.weekly : []) as unknown as WeeklyWindow[],
          closures: closuresForEvaluation(row.closureSet?.closures ?? []),
        };
    }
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
    const terminal = isTerminal(state);
    const wakeAt = terminal ? null : nextWakeAt(state);
    // what the customer typed into a sensitive variable is not kept once the flow no longer needs it
    if (terminal) {
      const vars = { ...state.vars };
      for (const declaration of Object.values(compiled.variables))
        if (
          declaration.sensitive &&
          vars[declaration.key] !== null &&
          vars[declaration.key] !== undefined
        )
          vars[declaration.key] = MASKED;
      state = { ...state, vars };
    }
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
  return routed;
}

/** Open runs whose work waits in a flow, oldest first (to release them when flows are off). */
export async function openFlowRuns(tx: Tx, tenantId: string, limit = 50): Promise<string[]> {
  const rows = await tx.$queryRaw<{ interaction_id: string }[]>(Prisma.sql`
    SELECT interaction_id FROM flow_runs
    WHERE tenant_id = ${tenantId}::uuid AND ended_at IS NULL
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
