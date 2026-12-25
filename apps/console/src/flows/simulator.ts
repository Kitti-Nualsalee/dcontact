/**
 * #1201 round 2b: try a flow in the editor. The same engine the runtime uses runs here with values the
 * tester picks (time, channel, queue status, whether a queue accepts the work); nothing is sent to the
 * server and nothing is stored.
 */
import {
  FLOW_LIMITS,
  PARTICIPANT_PROTOCOL,
  activeFlow,
  compileFlow,
  linkSubflows,
  simulateParticipant,
  startRun,
  step,
  type BusinessHoursSchedule as EngineSchedule,
  type CompiledFlowV1,
  type DtmfKey,
  type FlowDocumentV1,
  type FlowEffect,
  type FlowCustomer,
  type FlowDataTable,
  type FlowEnvironment,
  type FlowTraceEntry,
  type FlowEvent,
  type FlowLanguage,
  type FlowRunState,
  type QueueStatusSnapshot,
  type ParticipantReplyV1,
  type QuickReply,
  type SimulatorScript,
} from '@d-contact/flow-engine';

/** #1331 a bot a BOT step may hand the chat to, as the trial knows it */
export interface SimParticipant {
  name: string;
  kind: 'SIMULATOR' | 'EXTERNAL_HTTP' | 'VOICE_SIP';
  enabled: boolean;
  /** false when the server would refuse it, such as an outside bot behind an endpoint that is off */
  usable?: boolean;
  script: SimulatorScript | null;
}

export interface SimSettings {
  language: FlowLanguage;
  channel: 'WEBCHAT' | 'LINE' | 'VOICE';
  entryPointId: string;
  /** chat only */
  customerName: string;
  /** calls only */
  callerNumber?: string;
  dialedNumber?: string;
  /** calls only: length of the prompt files by lowercase id, so the simulated clock moves like a call */
  promptDurationSec?: Readonly<Record<string, number>>;
  /** simulated time the run starts at */
  at: Date;
  /** keyed by queue id (as written in the flow) */
  queueStatus: Record<string, QueueStatusSnapshot>;
  /** #1372 what an IDENTIFY step finds; absent or null = no customer */
  customer?: FlowCustomer | null;
  /** #1331 keyed by lowercase id: a practice bot answers by itself, the tester answers for another */
  participants?: Readonly<Record<string, SimParticipant>>;
  /** #1331 keyed by lowercase id: a call to an endpoint that is off or gone fails at once */
  connections?: Readonly<Record<string, { enabled: boolean }>>;
  /** #1372 6f keyed by lowercase id: the tables LOOKUP steps read, as saved now; a table left out fails the step */
  dataTables?: Readonly<Record<string, FlowDataTable>>;
}

export type SimLine =
  /** `participant`: written by the bot a BOT step handed the chat to, else by the flow */
  | {
      kind: 'bot';
      id: string;
      text: string;
      quickReplies: readonly QuickReply[];
      participant?: string;
    }
  /** #1331 a request the tester answers for an outside bot */
  | { kind: 'botTurn'; id: string; name: string | null }
  | { kind: 'botUnavailable'; id: string }
  | { kind: 'botNoAnswer'; id: string }
  | { kind: 'call'; id: string; method: 'GET' | 'POST'; path: string; fields: readonly string[] }
  | { kind: 'callResult'; id: string; ok: boolean }
  | { kind: 'callRefused'; id: string }
  | { kind: 'customer'; id: string; text: string }
  /** files a caller hears, in order */
  | { kind: 'play'; id: string; clips: readonly string[] }
  | { kind: 'key'; id: string; key: DtmfKey }
  | {
      kind: 'enqueue';
      id: string;
      queueId: string;
      fallbackQueueId?: string;
      /** calls only: what the caller hears and how long they can wait */
      waiting?: { maxWaitSec: number; clips: readonly string[]; timeoutClips: readonly string[] };
      /** #1372 6b the step's "waited too long" exit is connected: the limit leads there, not to a hang-up */
      overflow?: boolean;
    }
  | { kind: 'queued'; id: string; queueId: string }
  | { kind: 'queueFailed'; id: string }
  /** #1372 6b nobody answered in time: the flow went on by overflow */
  | { kind: 'queueOverflow'; id: string }
  /** #1372 6c the tester said whether the caller's message was kept for the team */
  | { kind: 'voicemail'; id: string; kept: boolean; queueId: string }
  /** #1372 6d the tester said whether the outside number answered */
  | { kind: 'transfer'; id: string; connected: boolean; number: string }
  /** #1372 6c the tester said whether the callback the caller asked for was booked */
  | { kind: 'callback'; id: string; booked: boolean; queueId: string }
  /** #1372 6b the tester said an Agent answered while the flow waited with the call */
  | { kind: 'queueTaken'; id: string; queueId: string }
  /** #1372 6g the answer to a survey would be kept for the team (a trial keeps nothing) */
  | { kind: 'survey'; id: string; score: number | null }
  | { kind: 'timeout'; id: string }
  | { kind: 'closed'; id: string }
  | { kind: 'abandoned'; id: string }
  | { kind: 'failed'; id: string; reason: string };

export interface SimSession {
  compiled: CompiledFlowV1;
  settings: SimSettings;
  /** the trigger step and its exit, drawn as passed once the run started */
  trigger: { nodeId: string; portId: string | null };
  /** time of the simulated clock; moves forward when the tester lets a wait time out */
  clock: Date;
  run: FlowRunState;
  /** schedules keyed by lowercase id, loaded once when the run starts */
  schedules: Readonly<Record<string, EngineSchedule>>;
  lines: SimLine[];
  /** the queue request that waits for the tester's answer */
  enqueue: Extract<FlowEffect, { type: 'enqueue' }> | null;
  /** #1331 an outside bot's turn that waits for the tester's answer */
  botRequest: Extract<FlowEffect, { type: 'participant.send' }> | null;
  /** #1331 an outside call that waits for the tester's answer */
  call: Extract<FlowEffect, { type: 'http.call' }> | null;
  /** a practice bot's turn, answered right after the effects are shown */
  practiceTurn: Extract<FlowEffect, { type: 'participant.send' }> | null;
  /** a call the server would refuse at once, answered right after the effects are shown */
  refusedCall: Extract<FlowEffect, { type: 'http.call' }> | null;
  nextId: number;
}

export type SimStartResult =
  | { ok: true; session: SimSession }
  | { ok: false; reason: 'NOT_COMPILABLE' | 'SCHEDULE_MISSING' | 'SUBFLOW_UNAVAILABLE' };

/** #1372 6e loads the published version of a subflow, for the trial to run it as a call would */
export type SimSubflowSource = (flowId: string) => Promise<FlowDocumentV1 | null>;

/**
 * #1372 6e the flow linked with the published subflows it calls, as a new run would take them. Null when a subflow
 * is not published or does not fit the call; the server reports why on the step.
 */
export async function simLink(
  document: FlowDocumentV1,
  source: SimSubflowSource,
): Promise<CompiledFlowV1 | null | undefined> {
  const compiled = compileFlow(document);
  if (!compiled.ok) return undefined;
  if (!compiled.compiled.references.subflowIds?.length) return compiled.compiled;
  const linked = await linkSubflows(
    // the flow being edited has no id here; a subflow calling it back is refused when it is saved
    '00000000-0000-4000-8000-000000000000',
    compiled.compiled,
    async (flowId) => {
      const published = await source(flowId).catch(() => null);
      const result = published ? compileFlow(published) : null;
      return result?.ok ? { versionId: flowId, compiled: result.compiled } : null;
    },
  );
  return linked.ok ? linked.compiled : null;
}

/** #1372 6e the flow whose step the run is on: the one tried, or a subflow it called */
function current(session: Pick<SimSession, 'compiled'>, run: FlowRunState): CompiledFlowV1 {
  return activeFlow(session.compiled, run) ?? session.compiled;
}

/** queues the flow asks the status of; the tester sets a status for each */
export function queueStatusQueues(document: FlowDocumentV1): string[] {
  const ids = new Set<string>();
  for (const node of document.nodes)
    if (node.type === 'CONDITION' && node.config.kind === 'QUEUE_STATUS')
      ids.add(node.config.queueId);
  return [...ids];
}

function edgesFromTrigger(document: FlowDocumentV1): string | null {
  return (
    document.edges.find((edge) => edge.source.nodeId === document.trigger.nodeId)?.source.portId ??
    null
  );
}

function environment(
  session: Pick<SimSession, 'settings' | 'schedules'>,
  now: Date,
): FlowEnvironment {
  const queueStatus: Record<string, QueueStatusSnapshot> = {};
  for (const [id, status] of Object.entries(session.settings.queueStatus))
    queueStatus[id.toLowerCase()] = status;
  const { promptDurationSec } = session.settings;
  return {
    now,
    businessHours: session.schedules,
    queueStatus,
    ...(promptDurationSec ? { promptDurationSec } : {}),
    customer: session.settings.customer ?? null,
    ...(session.settings.dataTables ? { dataTables: session.settings.dataTables } : {}),
    // #1372 6g a trial always asks: it knows no past answers and draws no sample
    surveyAskedAt: null,
    surveyRoll: 0,
  };
}

function scheduleMap(
  compiled: CompiledFlowV1,
  schedules: readonly (EngineSchedule & { id: string })[],
): Record<string, EngineSchedule> | null {
  const map: Record<string, EngineSchedule> = {};
  for (const schedule of schedules) map[schedule.id.toLowerCase()] = schedule;
  for (const id of compiled.references.businessHoursIds) if (!map[id.toLowerCase()]) return null;
  return map;
}

function apply(
  session: SimSession,
  result: { run: FlowRunState; effects: readonly FlowEffect[] },
): SimSession {
  const lines = [...session.lines];
  let nextId = session.nextId;
  let enqueue: SimSession['enqueue'] = null;
  let botRequest: SimSession['botRequest'] = null;
  let call: SimSession['call'] = null;
  let practiceTurn: SimSession['practiceTurn'] = null;
  let refusedCall: SimSession['refusedCall'] = null;
  const id = () => `l${nextId++}`;
  const botName = (participantId: string) =>
    session.settings.participants?.[participantId.toLowerCase()]?.name ?? null;
  // the bot the run talks to, for the author of its messages
  const speaking =
    result.run.wait?.kind === 'PARTICIPANT' || session.run.wait?.kind === 'PARTICIPANT'
      ? (() => {
          const nodeId =
            session.run.wait?.kind === 'PARTICIPANT'
              ? session.run.wait.nodeId
              : result.run.wait?.nodeId;
          const run = session.run.wait?.kind === 'PARTICIPANT' ? session.run : result.run;
          const node = nodeId ? current(session, run).nodes[nodeId] : undefined;
          return node?.type === 'BOT'
            ? botName((node.config as { participantId: string }).participantId)
            : null;
        })()
      : null;
  for (const effect of result.effects) {
    if (effect.type === 'message')
      lines.push({
        kind: 'bot',
        id: id(),
        text: effect.text,
        quickReplies: effect.quickReplies ?? [],
        ...(effect.sender === 'BOT' ? { participant: speaking ?? '' } : {}),
      });
    else if (effect.type === 'participant.send') {
      // `end` needs no answer
      if (!effect.token) continue;
      const participant = session.settings.participants?.[effect.participantId.toLowerCase()];
      // with the list loaded, a bot missing from it is refused, as the server does
      const refused = participant
        ? participant.enabled === false || participant.usable === false
        : session.settings.participants !== undefined;
      if (participant?.kind === 'SIMULATOR' || refused) practiceTurn = effect;
      else {
        botRequest = effect;
        lines.push({ kind: 'botTurn', id: id(), name: participant?.name ?? null });
      }
    } else if (effect.type === 'http.call') {
      const endpoints = session.settings.connections;
      if (endpoints && !endpoints[effect.connectionId.toLowerCase()]?.enabled) {
        refusedCall = effect;
        continue;
      }
      call = effect;
      lines.push({
        kind: 'call',
        id: id(),
        method: effect.method,
        path: effect.path || '/',
        fields: Object.keys(effect.body ?? {}),
      });
    } else if (effect.type === 'enqueue') {
      enqueue = effect;
      lines.push({
        kind: 'enqueue',
        id: id(),
        queueId: effect.queueId,
        ...(effect.fallbackQueueId ? { fallbackQueueId: effect.fallbackQueueId } : {}),
        ...(effect.waiting ? { waiting: effect.waiting } : {}),
        ...(result.run.wait?.kind === 'ENQUEUE' &&
        current(session, result.run).nodes[result.run.wait.nodeId]?.next.overflow
          ? { overflow: true }
          : {}),
      });
    } else if (effect.type === 'play') lines.push({ kind: 'play', id: id(), clips: effect.clips });
    // #1372 6c the prompt of a message plays like any other; the tone after it is not shown
    else if (effect.type === 'voicemail' && effect.clips.length)
      lines.push({ kind: 'play', id: id(), clips: effect.clips });
    // #1372 6d the prompt before the number is dialled
    else if (effect.type === 'transfer' && effect.clips.length)
      lines.push({ kind: 'play', id: id(), clips: effect.clips });
    else if (effect.type === 'survey')
      lines.push({ kind: 'survey', id: id(), score: effect.score });
    else if (effect.type === 'close') lines.push({ kind: 'closed', id: id() });
  }
  const outcome = result.run.outcome;
  if (outcome?.kind === 'QUEUED')
    lines.push({ kind: 'queued', id: id(), queueId: outcome.queueId });
  if (outcome?.kind === 'ABANDONED') lines.push({ kind: 'abandoned', id: id() });
  if (outcome?.kind === 'FAILED') lines.push({ kind: 'failed', id: id(), reason: outcome.reason });
  return {
    ...session,
    run: result.run,
    lines,
    enqueue,
    botRequest,
    call,
    practiceTurn,
    refusedCall,
    nextId,
  };
}

function reply(
  effect: Extract<FlowEffect, { type: 'participant.send' }>,
  status: ParticipantReplyV1['status'],
  text: string,
  summary?: string,
): ParticipantReplyV1 {
  return {
    sessionId: effect.sessionKey,
    turn: effect.turn,
    status,
    messages: text ? [{ type: 'text', text }] : [],
    ...(status === 'handoff' && summary ? { handoff: { reason: 'trial', summary } } : {}),
  };
}

/** A practice bot answers by itself, as the server does; one that is off is unavailable. */
function practice(session: SimSession): SimSession {
  let current = session;
  // every answer takes at least one step, and the engine stops a run past its step limit
  for (
    let guard = 0;
    (current.practiceTurn || current.refusedCall) && guard <= FLOW_LIMITS.stepsPerRun;
    guard += 1
  ) {
    if (current.refusedCall) {
      const call = current.refusedCall;
      current = sendOnce(
        { ...current, refusedCall: null, nextId: current.nextId + 1 },
        { type: 'http.result', token: call.token, ok: false },
        current.clock,
        [{ kind: 'callRefused', id: `l${current.nextId}` }],
      );
      continue;
    }
    if (!current.practiceTurn) break;
    const effect: Extract<FlowEffect, { type: 'participant.send' }> = current.practiceTurn;
    const participant = current.settings.participants?.[effect.participantId.toLowerCase()];
    const answer =
      participant?.enabled !== false && participant?.usable !== false && participant?.script
        ? simulateParticipant(participant.script, {
            protocol: PARTICIPANT_PROTOCOL,
            sessionId: effect.sessionKey,
            interactionId: 'trial',
            channel: current.settings.channel,
            turn: effect.turn,
            event: effect.event,
            language: current.settings.language,
            ...(effect.inputs ? { inputs: effect.inputs } : {}),
            ...(effect.text !== undefined
              ? { message: { type: 'text' as const, text: effect.text } }
              : {}),
            deadlineMs: effect.deadlineMs,
          })
        : null;
    const token = effect.token!;
    current = answer
      ? sendOnce(
          { ...current, practiceTurn: null },
          {
            type: 'participant.reply',
            token,
            reply: answer,
          },
          current.clock,
        )
      : sendOnce(
          { ...current, practiceTurn: null, nextId: current.nextId + 1 },
          { type: 'participant.error', token, error: 'UNAVAILABLE' },
          current.clock,
          [{ kind: 'botUnavailable', id: `l${current.nextId}` }],
        );
  }
  return current;
}

export function simStart(
  document: FlowDocumentV1,
  settings: SimSettings,
  schedules: readonly (EngineSchedule & { id: string })[],
  firstMessage?: string,
  /** #1372 6e from `simLink`: null when a subflow it calls cannot be run */
  linked?: CompiledFlowV1 | null,
): SimStartResult {
  if (linked === null) return { ok: false, reason: 'SUBFLOW_UNAVAILABLE' };
  const plain = compileFlow(document);
  if (!plain.ok) return { ok: false, reason: 'NOT_COMPILABLE' };
  const compiled = { compiled: linked ?? plain.compiled };
  const map = scheduleMap(compiled.compiled, schedules);
  if (!map) return { ok: false, reason: 'SCHEDULE_MISSING' };
  const triggerPort = edgesFromTrigger(document);
  const base = {
    compiled: compiled.compiled,
    settings,
    schedules: map,
    trigger: { nodeId: document.trigger.nodeId, portId: triggerPort },
  };
  const result = startRun(
    compiled.compiled,
    {
      language: settings.language,
      system: {
        channel: settings.channel,
        entryPointId: settings.entryPointId,
        ...(compiled.compiled.family === 'VOICE'
          ? {
              callerNumber: settings.callerNumber?.trim() || null,
              dialedNumber: settings.dialedNumber ?? null,
            }
          : { customerName: settings.customerName }),
      },
    },
    environment(base, settings.at),
  );
  const text = firstMessage?.trim();
  const session: SimSession = {
    ...base,
    clock: settings.at,
    run: result.run,
    lines: text ? [{ kind: 'customer', id: 'l0', text }] : [],
    enqueue: null,
    botRequest: null,
    call: null,
    practiceTurn: null,
    refusedCall: null,
    nextId: 1,
  };
  return { ok: true, session: settle(practice(apply(session, result))) };
}

function sendOnce(
  session: SimSession,
  event: FlowEvent,
  now: Date,
  extra: SimLine[] = [],
): SimSession {
  const result = step(session.compiled, session.run, event, environment(session, now));
  if (result.ignored) return session;
  return apply({ ...session, clock: now, lines: [...session.lines, ...extra] }, result);
}

function send(session: SimSession, event: FlowEvent, now: Date, extra: SimLine[] = []): SimSession {
  return practice(sendOnce(session, event, now, extra));
}

export function canAnswer(session: SimSession): boolean {
  const wait = session.run.wait;
  if (session.compiled.family !== 'CHAT') return false;
  // #1331 while a bot holds the chat, the customer answers the bot
  return wait?.kind === 'INPUT' || (wait?.kind === 'PARTICIPANT' && wait.phase === 'CUSTOMER');
}

export type SimBotAnswer =
  | { status: 'continue' | 'resolved' | 'handoff' | 'failed'; text: string; summary?: string }
  | { status: 'unavailable' }
  | { status: 'noAnswer' };

/** #1331 the tester answers for an outside bot */
export function simBotAnswer(session: SimSession, answer: SimBotAnswer): SimSession {
  const request = session.botRequest;
  const wait = session.run.wait;
  if (!request?.token || wait?.kind !== 'PARTICIPANT') return session;
  const next = { ...session, botRequest: null, nextId: session.nextId + 1 };
  if (answer.status === 'noAnswer')
    return send(next, { type: 'timer', token: wait.token }, new Date(wait.expiresAt), [
      { kind: 'botNoAnswer', id: `l${session.nextId}` },
    ]);
  if (answer.status === 'unavailable')
    return send(
      next,
      { type: 'participant.error', token: request.token, error: 'UNAVAILABLE' },
      session.clock,
      [{ kind: 'botUnavailable', id: `l${session.nextId}` }],
    );
  return send(
    session,
    {
      type: 'participant.reply',
      token: request.token,
      reply: reply(request, answer.status, answer.text.trim(), answer.summary?.trim()),
    },
    session.clock,
  );
}

/** #1331 the tester answers for the outside system an API step called */
export function simCallAnswer(
  session: SimSession,
  answer: { ok: true; body: unknown } | { ok: false },
): SimSession {
  const request = session.call;
  if (!request) return session;
  const line: SimLine = { kind: 'callResult', id: `l${session.nextId}`, ok: answer.ok };
  return send(
    { ...session, call: null, nextId: session.nextId + 1 },
    answer.ok
      ? { type: 'http.result', token: request.token, ok: true, status: 200, body: answer.body }
      : { type: 'http.result', token: request.token, ok: false, status: 500 },
    session.clock,
    [line],
  );
}

// ───────────────────────────── calls ─────────────────────────────

/** the prompt playing now: its place in the run and whether a key is taken while it plays */
function playing(session: SimSession): { token: string; keys: boolean } | null {
  const wait = session.run.wait;
  if (wait?.kind !== 'PLAYBACK' && !(wait?.kind === 'INPUT' && wait.prompting)) return null;
  const node = current(session, session.run).nodes[wait.nodeId];
  const interruptible = (node?.config as { interruptible?: boolean } | undefined)?.interruptible;
  return {
    token: wait.token,
    keys:
      wait.kind === 'INPUT' ? interruptible !== false : node?.type === 'PLAY' && !!interruptible,
  };
}

/** the prompt is heard to its end; the clock moves by its length */
function finishPrompt(session: SimSession, token: string): SimSession {
  const heard = [...session.lines].reverse().find((line) => line.kind === 'play');
  const seconds =
    heard?.kind === 'play'
      ? heard.clips.reduce(
          (sum, id) => sum + (session.settings.promptDurationSec?.[id.toLowerCase()] ?? 0),
          0,
        )
      : 0;
  return send(
    session,
    { type: 'playback.result', token, ok: true },
    new Date(session.clock.getTime() + seconds * 1000),
  );
}

/** Nothing can be pressed during these prompts, so the test goes straight to the next thing to do. */
function settle(session: SimSession): SimSession {
  let current = session;
  for (let prompt = playing(current); prompt && !prompt.keys; prompt = playing(current)) {
    const next = finishPrompt(current, prompt.token);
    if (next === current) break;
    current = next;
  }
  return current;
}

export type SimCallState = 'PROMPT' | 'KEYS' | null;

/** what the caller can do: press keys while a prompt plays, or after it */
export function simCallState(session: SimSession): SimCallState {
  if (session.compiled.family !== 'VOICE') return null;
  if (playing(session)) return 'PROMPT';
  return session.run.wait?.kind === 'INPUT' ? 'KEYS' : null;
}

export function simKey(session: SimSession, key: DtmfKey): SimSession {
  if (!simCallState(session)) return session;
  const line: SimLine = { kind: 'key', id: `l${session.nextId}`, key };
  return settle(
    send(
      { ...session, nextId: session.nextId + 1 },
      { type: 'digit', inputId: `sim-${session.nextId}`, digit: key },
      session.clock,
      [line],
    ),
  );
}

/** the caller listens to the whole prompt without pressing anything */
export function simHearPrompt(session: SimSession): SimSession {
  const prompt = playing(session);
  return prompt ? settle(finishPrompt(session, prompt.token)) : session;
}

export function simAnswer(session: SimSession, text: string, optionId?: string): SimSession {
  if (!canAnswer(session)) return session;
  const line: SimLine = { kind: 'customer', id: `l${session.nextId}`, text };
  return send(
    { ...session, nextId: session.nextId + 1 },
    { type: 'input', inputId: `sim-${session.nextId}`, text, ...(optionId ? { optionId } : {}) },
    session.clock,
    [line],
  );
}

/** the customer stays silent until the prompt times out */
export function simTimeout(session: SimSession): SimSession {
  const wait = session.run.wait;
  if (wait?.kind === 'PARTICIPANT' && wait.phase === 'CUSTOMER')
    return send(
      { ...session, nextId: session.nextId + 1 },
      { type: 'timer', token: wait.token },
      new Date(wait.expiresAt),
      [{ kind: 'timeout', id: `l${session.nextId}` }],
    );
  if (wait?.kind !== 'INPUT') return session;
  const at = new Date(wait.expiresAt);
  // a pause after the last key of a number completes it; that is not silence
  const typed = wait.digits !== undefined;
  return settle(
    send(
      { ...session, nextId: session.nextId + 1 },
      { type: 'timer', token: wait.token },
      at,
      typed ? [] : [{ kind: 'timeout', id: `l${session.nextId}` }],
    ),
  );
}

/** the tester answers the queue request: accepted by the queue (or its fallback) or not */
export function simQueueAnswer(
  session: SimSession,
  answer: 'primary' | 'fallback' | 'failed',
): SimSession {
  const request = session.enqueue;
  if (!request) return session;
  if (answer === 'failed') {
    const line: SimLine = { kind: 'queueFailed', id: `l${session.nextId}` };
    return settle(
      send(
        { ...session, nextId: session.nextId + 1 },
        { type: 'enqueue.result', token: request.token, ok: false },
        session.clock,
        [line],
      ),
    );
  }
  const queueId =
    answer === 'fallback' && request.fallbackQueueId ? request.fallbackQueueId : request.queueId;
  return send(
    session,
    { type: 'enqueue.result', token: request.token, ok: true, queueId },
    session.clock,
  );
}

/** #1372 6b the queue a flow waits at, when the flow waits with the call (its overflow exit is connected) */
export function simQueueWait(session: SimSession): { queueId: string } | null {
  const wait = session.run.wait;
  return wait?.kind === 'QUEUED' ? { queueId: wait.queueId } : null;
}

/** #1372 6b the tester says how the wait in the queue ended: an Agent answered, or nobody did in time */
export function simQueueWaitEnd(session: SimSession, end: 'taken' | 'overflow'): SimSession {
  const wait = session.run.wait;
  if (wait?.kind !== 'QUEUED') return session;
  if (end === 'taken')
    return send(
      { ...session, nextId: session.nextId + 1 },
      { type: 'queue.taken', token: wait.token },
      session.clock,
      [{ kind: 'queueTaken', id: `l${session.nextId}`, queueId: wait.queueId }],
    );
  const line: SimLine = { kind: 'queueOverflow', id: `l${session.nextId}` };
  return settle(
    send(
      { ...session, nextId: session.nextId + 1 },
      { type: 'queue.overflow', token: wait.token },
      session.clock,
      [line],
    ),
  );
}

/** #1372 6c the team a callback step would book for, while the run waits for the booking */
export function simCallbackWait(session: SimSession): { queueId: string } | null {
  const wait = session.run.wait;
  if (wait?.kind !== 'CALLBACK') return null;
  const config = current(session, session.run).nodes[wait.nodeId]?.config as
    { queueId?: string } | undefined;
  return { queueId: config?.queueId ?? '' };
}

/** #1372 6c the tester says whether the callback could be booked (a known number the team may call) */
export function simCallbackEnd(session: SimSession, booked: boolean): SimSession {
  const wait = session.run.wait;
  if (wait?.kind !== 'CALLBACK') return session;
  const queueId = simCallbackWait(session)!.queueId;
  const line: SimLine = { kind: 'callback', id: `l${session.nextId}`, booked, queueId };
  return settle(
    send(
      { ...session, nextId: session.nextId + 1 },
      {
        type: 'callback.result',
        token: wait.token,
        ok: booked,
        ...(booked ? {} : { reason: 'SIMULATED' }),
      },
      session.clock,
      [line],
    ),
  );
}

/** #1372 6c the team a message would go to, while the caller is leaving it */
export function simVoicemailWait(session: SimSession): { queueId: string; maxSec: number } | null {
  const wait = session.run.wait;
  if (wait?.kind !== 'VOICEMAIL') return null;
  const config = current(session, session.run).nodes[wait.nodeId]?.config as
    { queueId?: string; maxSec?: number } | undefined;
  return { queueId: config?.queueId ?? '', maxSec: config?.maxSec ?? 0 };
}

/** #1372 6c the tester says whether the message was kept (a known number the team may call, who spoke) */
export function simVoicemailEnd(session: SimSession, kept: boolean): SimSession {
  const wait = session.run.wait;
  if (wait?.kind !== 'VOICEMAIL') return session;
  const queueId = simVoicemailWait(session)!.queueId;
  const line: SimLine = { kind: 'voicemail', id: `l${session.nextId}`, kept, queueId };
  return settle(
    send(
      { ...session, nextId: session.nextId + 1 },
      {
        type: 'voicemail.result',
        token: wait.token,
        ok: kept,
        ...(kept ? {} : { reason: 'SIMULATED' }),
      },
      session.clock,
      [line],
    ),
  );
}

/** #1372 6d the number the caller is being sent to, while it rings */
export function simTransferWait(session: SimSession): { number: string; ringSec: number } | null {
  const wait = session.run.wait;
  if (wait?.kind !== 'TRANSFER') return null;
  const config = current(session, session.run).nodes[wait.nodeId]?.config as
    { number?: string; ringSec?: number } | undefined;
  return { number: config?.number ?? '', ringSec: config?.ringSec ?? 0 };
}

/** #1372 6d the tester says whether the number answered (then the caller is with it and the test is over) */
export function simTransferEnd(session: SimSession, connected: boolean): SimSession {
  const wait = session.run.wait;
  if (wait?.kind !== 'TRANSFER') return session;
  const number = simTransferWait(session)!.number;
  const line: SimLine = { kind: 'transfer', id: `l${session.nextId}`, connected, number };
  return settle(
    send(
      { ...session, nextId: session.nextId + 1 },
      {
        type: 'transfer.result',
        token: wait.token,
        ok: connected,
        ...(connected ? {} : { reason: 'SIMULATED' }),
      },
      session.clock,
      [line],
    ),
  );
}

export function simAbandon(session: SimSession): SimSession {
  return send(session, { type: 'abandon' }, session.clock);
}

/** steps the run went through and the exit taken from each, for the canvas highlight */
export interface FlowTrail {
  visited: ReadonlySet<string>;
  taken: ReadonlySet<string>;
  current: string | null;
}

function trailOf(
  trigger: { nodeId: string; portId: string | null },
  trace: readonly FlowTraceEntry[],
  current: string | null,
): FlowTrail {
  const visited = new Set<string>([trigger.nodeId]);
  const taken = new Set<string>();
  if (trigger.portId) taken.add(`${trigger.nodeId}:${trigger.portId}`);
  for (const entry of trace) {
    // #1372 6e steps inside a subflow are not on this canvas: its SUBFLOW step stands for them
    if (entry.type === 'EVENT' || entry.flowId) continue;
    visited.add(entry.nodeId);
    if (entry.port) taken.add(`${entry.nodeId}:${entry.port}`);
  }
  return { visited, taken, current };
}

/** The steps and exits a real run passed, drawn on the document shown. */
export function traceTrail(
  document: FlowDocumentV1,
  trace: readonly FlowTraceEntry[],
  current: string | null,
): FlowTrail {
  return trailOf(
    { nodeId: document.trigger.nodeId, portId: edgesFromTrigger(document) },
    trace,
    current,
  );
}

export function simTrail(session: SimSession | null): FlowTrail {
  if (!session) return { visited: new Set(), taken: new Set(), current: null };
  // a finished test waits nowhere
  return trailOf(
    session.trigger,
    session.run.trace,
    session.run.outcome ? null : (session.run.frames?.[0]?.nodeId ?? session.run.nodeId),
  );
}

/** current values with sensitive ones hidden */
export function simVariables(
  session: SimSession,
): { key: string; label?: string; value: string; sensitive: boolean }[] {
  // #1372 6e inside a subflow only its own variables exist
  return Object.values(current(session, session.run).variables).map((declaration) => {
    const raw = session.run.vars[declaration.key];
    return {
      key: declaration.key,
      ...(declaration.label ? { label: declaration.label } : {}),
      value: raw === null || raw === undefined ? '' : String(raw),
      sensitive: declaration.sensitive === true,
    };
  });
}

/** #1372 6e the subflow (lowercase id) the run is in now, if any */
export function simSubflowId(session: SimSession): string | null {
  return session.run.outcome ? null : (session.run.frames?.at(-1)?.flowId ?? null);
}
