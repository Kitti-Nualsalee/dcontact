/**
 * #1365 the BOT node of a voice flow: the call goes to an outside voice bot (`VOICE_SIP`, ADR-042 §10).
 *
 * - The session starts like an outside chat bot's: a `start` request of `dc.participant.v1` is written for the API's
 *   outbound worker, which signs and sends it to the participant's endpoint (with the inputs the node lists, redacted
 *   as the participant says). The SIP call carries only the session id.
 * - Once the bot took the request (HTTP 202 and nothing else: a voice bot reports once, at the end of its call, so a
 *   `continue` is an invalid reply and a 200 with `resolved`/`handoff` ends the step without a call) the host dials it
 *   at its outside number over the tenant's outside route and joins the caller to it. Nothing of the call with the
 *   bot is recorded.
 * - The bot reports to the `replyUrl` of the request. The API keeps that answer on the session and wakes the run; the
 *   host gives it to the flow on its next tick and hangs up the bot's leg if it is still there.
 * - A bot that hangs up without reporting is a failure; one that never took the request is late (timeout).
 * - The voice host runs in the telephony node, so the outbound worker and this host only meet in the database.
 */
import { Prisma } from '@d-contact/db';
import {
  PARTICIPANT_PROTOCOL,
  redactValues,
  type FlowEffect,
  type FlowEvent,
  type FlowRunState,
  type FlowScalar,
  type ParticipantRequestV1,
} from '@d-contact/flow-engine';
import { automationRestricted } from './flow-governance.js';

type Tx = Prisma.TransactionClient;
type SendEffect = Extract<FlowEffect, { type: 'participant.send' }>;
type BotEvent = Extract<FlowEvent, { type: 'participant.reply' | 'participant.error' }>;

/** How often a run whose bot has not taken the call yet is looked at again. */
export const VOICE_BOT_POLL_MS = 1_000;
/** a dialled bot whose leg never answered nor ended (an originate that was lost) is unreachable after its ring time and this */
const RING_GRACE_MS = 5_000;
/**
 * a bot reports over HTTPS and hangs up over SIP; the hang-up may come first. A leg that ended waits this long for
 * the report before the bot counts as failed.
 */
const REPORT_GRACE_MS = 4_000;
/**
 * how often the leg of a bot the caller talks to is checked: its end is an ESL event, which a restart or a lost
 * connection of the telephony node can miss, and the caller would hear silence until the session's limit
 */
export const VOICE_BOT_CHECK_MS = 5_000;

export type VoiceBotAction =
  | {
      type: 'bot.dial';
      token: string;
      legUuid: string;
      sessionId: string;
      number: string;
      ringSec: number;
    }
  /** the bot's leg answered: the caller is joined to it */
  | { type: 'bot.bridge'; legUuid: string }
  | { type: 'bot.hangup'; legUuid: string }
  /** is the bot's leg still up? One that is gone is reported as `bot.leg` ended */
  | { type: 'bot.check'; legUuid: string };

interface BotRun {
  id: string;
  interactionId: string;
  state: FlowRunState;
}

interface SessionRow {
  id: string;
  status: string;
  startedAt: Date;
  voiceLegUuid: string | null;
  voiceDialedAt: Date | null;
  voiceAnsweredAt: Date | null;
  voiceEndedAt: Date | null;
  voiceAnswer: Prisma.JsonValue | null;
}

/** What the host does for a `participant.send` of a voice flow; the event goes to the flow at once when set. */
export async function voiceBotSend(
  tx: Tx,
  tenantId: string,
  run: BotRun,
  effect: SendEffect,
  now: Date,
): Promise<{ event: BotEvent | null; actions: VoiceBotAction[]; waiting: boolean }> {
  const none = { event: null, actions: [], waiting: false };
  if (effect.event === 'end') {
    const session = await openSession(tx, tenantId, run.id, effect.sessionKey);
    if (!session) return none;
    await writeRequest(tx, tenantId, run, effect, session.id, null);
    return {
      ...none,
      actions: session.voiceLegUuid ? [{ type: 'bot.hangup', legUuid: session.voiceLegUuid }] : [],
    };
  }
  const error = (code: 'UNAVAILABLE' | 'REFUSED' | 'RESTRICTED') => ({
    ...none,
    event: effect.token
      ? { type: 'participant.error' as const, token: effect.token, error: code }
      : null,
  });
  // a voice bot has no turns after its start: anything else is a flow it does not belong to
  if (effect.event !== 'start' || !effect.token) return error('UNAVAILABLE');
  const participant = await tx.automationParticipant.findFirst({
    where: { tenantId, id: effect.participantId },
    select: {
      id: true,
      kind: true,
      enabled: true,
      dialNumber: true,
      redact: true,
      monthlySessionLimit: true,
      connection: { select: { enabled: true } },
    },
  });
  if (
    !participant?.enabled ||
    participant.kind !== 'VOICE_SIP' ||
    !participant.dialNumber ||
    participant.connection?.enabled !== true
  )
    return error('REFUSED');
  // ADR-042 §10: a customer Contact Governance restricts is not handed to a bot at all
  if (await automationRestricted(tx, tenantId, run.interactionId, 'VOICE', now))
    return error('RESTRICTED');
  if (participant.monthlySessionLimit !== null) {
    // as for chat bots, the count and the new row are not serialised: a busy month may go a few over
    const used = await tx.automationSession.count({
      where: {
        tenantId,
        participantId: participant.id,
        startedAt: { gte: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) },
      },
    });
    if (used >= participant.monthlySessionLimit) return error('REFUSED');
  }
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO automation_sessions (tenant_id, participant_id, run_id, interaction_id, session_key, turns,
      started_at)
    VALUES (${tenantId}::uuid, ${participant.id}::uuid, ${run.id}::uuid, ${run.interactionId}::uuid,
      ${effect.sessionKey}, 1, ${now})
    ON CONFLICT (tenant_id, run_id, session_key) DO UPDATE SET session_key = EXCLUDED.session_key
    RETURNING id`;
  const inputs = effect.inputs
    ? redactValues(effect.inputs as Record<string, FlowScalar>, participant.redact)
    : undefined;
  await writeRequest(tx, tenantId, run, effect, row!.id, inputs);
  return { ...none, waiting: true };
}

/**
 * A due run waiting for its voice bot: the bot's answer kept by the API, the call to dial once the bot took the
 * request, or nothing yet. `poll` = look again soon (the bot has not taken the call), after `pollMs` when set.
 */
export async function voiceBotDue(
  tx: Tx,
  tenantId: string,
  run: BotRun,
  now: Date,
  ringSec: number,
): Promise<{ event: BotEvent | null; actions: VoiceBotAction[]; poll: boolean; pollMs?: number }> {
  const wait = run.state.wait;
  const nothing = { event: null, actions: [], poll: false };
  if (wait?.kind !== 'PARTICIPANT') return nothing;
  const session = await openSession(tx, tenantId, run.id, wait.sessionKey);
  if (!session) return nothing;
  // the leg is hung up by closeVoiceBotSessions once the flow has left the node
  const answer = readAnswer(session.voiceAnswer, wait.token);
  if (answer) {
    await tx.$executeRaw`UPDATE automation_sessions SET voice_answer = NULL
      WHERE tenant_id = ${tenantId}::uuid AND id = ${session.id}::uuid`;
    // a voice bot answers once, at the end of its call (202, then the callback): a `continue` has no turn to go on
    // to, and the request it answered is already settled, so a later report could not reach the flow
    if (answer.type === 'participant.reply' && answer.reply.status === 'continue')
      return {
        event: { type: 'participant.error', token: wait.token, error: 'INVALID_REPLY' },
        actions: [],
        poll: false,
      };
    return { event: answer, actions: [], poll: false };
  }
  if (session.voiceEndedAt) {
    // the leg ended without a report: give the report a moment, it may still be on its way
    if (now.getTime() - session.voiceEndedAt.getTime() < REPORT_GRACE_MS)
      return { ...nothing, poll: true };
    return {
      event: { type: 'participant.error', token: wait.token, error: 'UNAVAILABLE' },
      actions: [],
      poll: false,
    };
  }
  if (session.voiceDialedAt) {
    // the caller talks to the bot: its leg is checked now and then, in case its end was missed
    if (session.voiceAnsweredAt)
      return {
        event: null,
        actions: session.voiceLegUuid ? [{ type: 'bot.check', legUuid: session.voiceLegUuid }] : [],
        poll: true,
        pollMs: VOICE_BOT_CHECK_MS,
      };
    // dialled and still ringing: an answer or an end comes as `bot.leg`; a leg that never reports is unreachable
    if (now.getTime() - session.voiceDialedAt.getTime() < ringSec * 1_000 + RING_GRACE_MS)
      return { ...nothing, poll: true };
    return {
      event: { type: 'participant.error', token: wait.token, error: 'UNAVAILABLE' },
      actions: [],
      poll: false,
    };
  }
  const [start] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM flow_outbound_requests
    WHERE tenant_id = ${tenantId}::uuid AND session_id = ${session.id}::uuid AND turn = 1`;
  const took = start?.status === 'AWAITING_CALLBACK';
  if (!took) {
    // a bot that never took the request is late, as a chat bot that never answers (#1347)
    if (now.getTime() - session.startedAt.getTime() >= ringSec * 1_000)
      return {
        event: { type: 'participant.error', token: wait.token, error: 'TIMEOUT' },
        actions: [],
        poll: false,
      };
    return { ...nothing, poll: true };
  }
  const participant = await tx.automationSession.findFirstOrThrow({
    where: { tenantId, id: session.id },
    select: {
      participant: {
        select: { dialNumber: true, enabled: true, connection: { select: { enabled: true } } },
      },
    },
  });
  // switched off after it took the request: not called
  const { dialNumber: number, enabled, connection } = participant.participant;
  if (!number || !enabled || !connection?.enabled)
    return {
      event: { type: 'participant.error', token: wait.token, error: 'UNAVAILABLE' },
      actions: [],
      poll: false,
    };
  const [dialed] = await tx.$queryRaw<{ legUuid: string }[]>`
    UPDATE automation_sessions SET voice_leg_uuid = gen_random_uuid(), voice_dialed_at = ${now},
      voice_answer = NULL
    WHERE tenant_id = ${tenantId}::uuid AND id = ${session.id}::uuid AND voice_dialed_at IS NULL
    RETURNING voice_leg_uuid AS "legUuid"`;
  if (!dialed) return nothing;
  return {
    event: null,
    actions: [
      {
        type: 'bot.dial',
        token: wait.token,
        legUuid: dialed.legUuid,
        sessionId: session.id,
        number,
        ringSec,
      },
    ],
    // looked at every second while it rings, so a leg that never reports is caught after its ring time
    poll: true,
  };
}

/**
 * The bot's leg answered or ended. An answer joins the caller to the bot. An end is noted and the run woken soon:
 * `voiceBotDue` takes the report that came (or comes within REPORT_GRACE_MS), or else the bot failed.
 */
export async function voiceBotLeg(
  tx: Tx,
  tenantId: string,
  run: BotRun,
  legUuid: string,
  state: 'answered' | 'ended',
  now: Date,
): Promise<{ actions: VoiceBotAction[]; wake: boolean }> {
  const nothing = { actions: [], wake: false };
  const wait = run.state.wait;
  // a leg of a bot the flow has left: it is hung up when it answers
  const stray = { actions: [{ type: 'bot.hangup' as const, legUuid }], wake: false };
  if (wait?.kind !== 'PARTICIPANT') return state === 'answered' ? stray : nothing;
  const session = await openSession(tx, tenantId, run.id, wait.sessionKey);
  if (session?.voiceLegUuid !== legUuid || session.status !== 'OPEN')
    return state === 'answered' ? stray : nothing;
  if (state === 'answered') {
    const marked = await tx.$executeRaw`UPDATE automation_sessions SET voice_answered_at = ${now}
      WHERE tenant_id = ${tenantId}::uuid AND id = ${session.id}::uuid AND voice_answered_at IS NULL`;
    return marked ? { actions: [{ type: 'bot.bridge', legUuid }], wake: false } : nothing;
  }
  const ended = await tx.$executeRaw`UPDATE automation_sessions SET voice_ended_at = ${now}
    WHERE tenant_id = ${tenantId}::uuid AND id = ${session.id}::uuid AND voice_ended_at IS NULL`;
  return { actions: [], wake: ended > 0 };
}

/**
 * Bot sessions of a run the flow has left: their status from the port the flow took, as for chat bots. Returns the
 * hang-up of each one's leg, which may still be up (the flow left on its own timer, or the leg rings still).
 */
export async function closeVoiceBotSessions(
  tx: Tx,
  tenantId: string,
  runId: string,
  state: FlowRunState,
  now: Date,
): Promise<VoiceBotAction[]> {
  const hangups: VoiceBotAction[] = [];
  const open = await tx.automationSession.findMany({
    where: { tenantId, runId, status: 'OPEN' },
    select: { id: true, sessionKey: true, voiceLegUuid: true },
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
        voiceAnswer: Prisma.DbNull,
        ...(status === 'HANDOFF' && state.handoff?.reason
          ? { handoffReason: state.handoff.reason.slice(0, 100) }
          : {}),
      },
    });
    if (session.voiceLegUuid) hangups.push({ type: 'bot.hangup', legUuid: session.voiceLegUuid });
  }
  return hangups;
}

/**
 * A run that ends without the engine (its step breaks, or flows were switched off): its bot sessions end with it,
 * each bot is told (`end`, FLOW_STOPPED) and its leg is hung up, so the caller does not stay on a bot while queued.
 */
export async function stopVoiceBotSessions(
  tx: Tx,
  tenantId: string,
  run: BotRun,
  now: Date,
): Promise<VoiceBotAction[]> {
  const open = await tx.$queryRaw<
    { id: string; participantId: string; voiceLegUuid: string | null; turn: number | null }[]
  >`
    UPDATE automation_sessions s SET status = 'ENDED', ended_at = ${now}, voice_answer = NULL
    WHERE s.tenant_id = ${tenantId}::uuid AND s.run_id = ${run.id}::uuid AND s.status = 'OPEN'
    RETURNING s.id, s.participant_id AS "participantId", s.voice_leg_uuid AS "voiceLegUuid",
      (SELECT max(r.turn) FROM flow_outbound_requests r
        WHERE r.tenant_id = s.tenant_id AND r.session_id = s.id) AS turn`;
  const hangups: VoiceBotAction[] = [];
  for (const session of open) {
    // a bot that never got its start has nothing to end
    if (session.turn !== null)
      await writeRequest(
        tx,
        tenantId,
        run,
        {
          type: 'participant.send',
          token: null,
          nodeId: run.state.nodeId ?? '',
          participantId: session.participantId,
          sessionKey: '',
          turn: session.turn + 1,
          event: 'end',
          reason: 'FLOW_STOPPED',
          deadlineMs: 5_000,
        },
        session.id,
        null,
      );
    if (session.voiceLegUuid) hangups.push({ type: 'bot.hangup', legUuid: session.voiceLegUuid });
  }
  return hangups;
}

async function openSession(
  tx: Tx,
  tenantId: string,
  runId: string,
  sessionKey: string,
): Promise<SessionRow | null> {
  return tx.automationSession.findFirst({
    where: { tenantId, runId, sessionKey },
    select: {
      id: true,
      status: true,
      startedAt: true,
      voiceLegUuid: true,
      voiceDialedAt: true,
      voiceAnsweredAt: true,
      voiceEndedAt: true,
      voiceAnswer: true,
    },
  });
}

/** The kept answer, if it is for the request the flow waits on. */
function readAnswer(value: Prisma.JsonValue | null, token: string): BotEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const answer = value as unknown as BotEvent;
  if (answer.token !== token) return null;
  return answer.type === 'participant.reply' || answer.type === 'participant.error' ? answer : null;
}

async function writeRequest(
  tx: Tx,
  tenantId: string,
  run: BotRun,
  effect: SendEffect,
  sessionId: string,
  inputs: Record<string, FlowScalar> | undefined | null,
): Promise<void> {
  const request: ParticipantRequestV1 = {
    protocol: PARTICIPANT_PROTOCOL,
    sessionId,
    interactionId: run.interactionId,
    channel: 'VOICE',
    turn: effect.turn,
    event: effect.event,
    language: run.state.language,
    ...(inputs ? { inputs } : {}),
    ...(effect.reason ? { reason: effect.reason } : {}),
    deadlineMs: effect.deadlineMs,
    // the API's outbound worker adds the replyUrl: the callback base is its setting
  };
  await tx.$executeRaw`
    INSERT INTO flow_outbound_requests (tenant_id, run_id, interaction_id, kind, token, session_id, turn,
      participant_id, payload)
    VALUES (${tenantId}::uuid, ${run.id}::uuid, ${run.interactionId}::uuid, 'PARTICIPANT', ${effect.token},
      ${sessionId}::uuid, ${effect.turn}, ${effect.participantId}::uuid, ${JSON.stringify(request)}::jsonb)
    ON CONFLICT (tenant_id, session_id, turn) WHERE session_id IS NOT NULL DO NOTHING`;
}
