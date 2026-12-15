/**
 * #1201 round 2b: try a flow in the editor. The same engine the runtime uses runs here with values the
 * tester picks (time, channel, queue status, whether a queue accepts the work); nothing is sent to the
 * server and nothing is stored.
 */
import {
  compileFlow,
  startRun,
  step,
  type BusinessHoursSchedule as EngineSchedule,
  type CompiledFlowV1,
  type DtmfKey,
  type FlowDocumentV1,
  type FlowEffect,
  type FlowEnvironment,
  type FlowTraceEntry,
  type FlowEvent,
  type FlowLanguage,
  type FlowRunState,
  type QueueStatusSnapshot,
  type QuickReply,
} from '@d-contact/flow-engine';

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
}

export type SimLine =
  | { kind: 'bot'; id: string; text: string; quickReplies: readonly QuickReply[] }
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
    }
  | { kind: 'queued'; id: string; queueId: string }
  | { kind: 'queueFailed'; id: string }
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
  nextId: number;
}

export type SimStartResult =
  { ok: true; session: SimSession } | { ok: false; reason: 'NOT_COMPILABLE' | 'SCHEDULE_MISSING' };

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
  const id = () => `l${nextId++}`;
  for (const effect of result.effects) {
    if (effect.type === 'message')
      lines.push({
        kind: 'bot',
        id: id(),
        text: effect.text,
        quickReplies: effect.quickReplies ?? [],
      });
    else if (effect.type === 'enqueue') {
      enqueue = effect;
      lines.push({
        kind: 'enqueue',
        id: id(),
        queueId: effect.queueId,
        ...(effect.fallbackQueueId ? { fallbackQueueId: effect.fallbackQueueId } : {}),
        ...(effect.waiting ? { waiting: effect.waiting } : {}),
      });
    } else if (effect.type === 'play') lines.push({ kind: 'play', id: id(), clips: effect.clips });
    else if (effect.type === 'close') lines.push({ kind: 'closed', id: id() });
  }
  const outcome = result.run.outcome;
  if (outcome?.kind === 'QUEUED')
    lines.push({ kind: 'queued', id: id(), queueId: outcome.queueId });
  if (outcome?.kind === 'ABANDONED') lines.push({ kind: 'abandoned', id: id() });
  if (outcome?.kind === 'FAILED') lines.push({ kind: 'failed', id: id(), reason: outcome.reason });
  return { ...session, run: result.run, lines, enqueue, nextId };
}

export function simStart(
  document: FlowDocumentV1,
  settings: SimSettings,
  schedules: readonly (EngineSchedule & { id: string })[],
  firstMessage?: string,
): SimStartResult {
  const compiled = compileFlow(document);
  if (!compiled.ok) return { ok: false, reason: 'NOT_COMPILABLE' };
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
    nextId: 1,
  };
  return { ok: true, session: settle(apply(session, result)) };
}

function send(session: SimSession, event: FlowEvent, now: Date, extra: SimLine[] = []): SimSession {
  const result = step(session.compiled, session.run, event, environment(session, now));
  if (result.ignored) return session;
  return apply({ ...session, clock: now, lines: [...session.lines, ...extra] }, result);
}

export function canAnswer(session: SimSession): boolean {
  return session.run.wait?.kind === 'INPUT' && session.compiled.family === 'CHAT';
}

// ───────────────────────────── calls ─────────────────────────────

/** the prompt playing now: its place in the run and whether a key is taken while it plays */
function playing(session: SimSession): { token: string; keys: boolean } | null {
  const wait = session.run.wait;
  if (wait?.kind !== 'PLAYBACK' && !(wait?.kind === 'INPUT' && wait.prompting)) return null;
  const node = session.compiled.nodes[wait.nodeId];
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
    if (entry.type === 'EVENT') continue;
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
    session.run.outcome ? null : session.run.nodeId,
  );
}

/** current values with sensitive ones hidden */
export function simVariables(
  session: SimSession,
): { key: string; label?: string; value: string; sensitive: boolean }[] {
  return Object.values(session.compiled.variables).map((declaration) => {
    const raw = session.run.vars[declaration.key];
    return {
      key: declaration.key,
      ...(declaration.label ? { label: declaration.label } : {}),
      value: raw === null || raw === undefined ? '' : String(raw),
      sensitive: declaration.sensitive === true,
    };
  });
}
