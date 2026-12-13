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
  channel: 'WEBCHAT' | 'LINE';
  entryPointId: string;
  customerName: string;
  /** simulated time the run starts at */
  at: Date;
  /** keyed by queue id (as written in the flow) */
  queueStatus: Record<string, QueueStatusSnapshot>;
}

export type SimLine =
  | { kind: 'bot'; id: string; text: string; quickReplies: readonly QuickReply[] }
  | { kind: 'customer'; id: string; text: string }
  | { kind: 'enqueue'; id: string; queueId: string; fallbackQueueId?: string }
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
  return { now, businessHours: session.schedules, queueStatus };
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
      });
    } else lines.push({ kind: 'closed', id: id() });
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
        customerName: settings.customerName,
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
  return { ok: true, session: apply(session, result) };
}

function send(session: SimSession, event: FlowEvent, now: Date, extra: SimLine[] = []): SimSession {
  const result = step(session.compiled, session.run, event, environment(session, now));
  if (result.ignored) return session;
  return apply({ ...session, clock: now, lines: [...session.lines, ...extra] }, result);
}

export function canAnswer(session: SimSession): boolean {
  return session.run.wait?.kind === 'INPUT';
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
  const line: SimLine = { kind: 'timeout', id: `l${session.nextId}` };
  return send(
    { ...session, nextId: session.nextId + 1 },
    { type: 'timer', token: wait.token },
    at,
    [line],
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
    return send(
      { ...session, nextId: session.nextId + 1 },
      { type: 'enqueue.result', token: request.token, ok: false },
      session.clock,
      [line],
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
