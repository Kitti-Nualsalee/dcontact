/**
 * #1201: sample runs of the review harness's "Main web chat" flow, and the summary the server would give
 * for them. Follows the rules of `apps/api/src/flow-runs.ts`: every count is of runs, and where runs
 * stopped comes from the outcome's step.
 */
import type { FlowTraceEntry } from '@d-contact/flow-engine';
import type { FlowRunDetail, FlowRunOutcome, FlowRunSummary } from './api.js';

type Step = [
  nodeId: string,
  type: FlowTraceEntry['type'],
  port?: string,
  note?: string,
  value?: string,
];

const PATHS: {
  outcome: FlowRunOutcome | null;
  nodeId: string | null;
  steps: Step[];
  reason?: string;
}[] = [
  {
    outcome: 'QUEUED',
    nodeId: 'toBilling',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'open'],
      ['menu', 'COLLECT', undefined, 'prompt'],
      ['menu', 'COLLECT', 'billing', undefined, 'billing'],
      ['toBilling', 'QUEUE', undefined, 'queued'],
    ],
  },
  {
    outcome: 'QUEUED',
    nodeId: 'toGeneral',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'open'],
      ['menu', 'COLLECT', undefined, 'prompt'],
      ['menu', 'COLLECT', 'noMatch', undefined, 'refund please'],
      ['toGeneral', 'QUEUE', undefined, 'queued'],
    ],
  },
  {
    outcome: 'ABANDONED',
    nodeId: 'menu',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'open'],
      ['menu', 'COLLECT', undefined, 'prompt'],
      ['menu', 'EVENT', undefined, 'abandoned'],
    ],
  },
  {
    outcome: 'ENDED',
    nodeId: 'closed',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'closed'],
      ['closed', 'END'],
    ],
  },
  {
    outcome: 'ENDED',
    nodeId: 'closed',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'open'],
      ['menu', 'COLLECT', undefined, 'prompt'],
      ['menu', 'COLLECT', 'billing', undefined, 'billing'],
      ['toBilling', 'QUEUE', 'failed', 'enqueue-failed'],
      ['closed', 'END'],
    ],
  },
  {
    outcome: 'FAILED',
    nodeId: 'toGeneral',
    reason: 'QUEUE_UNRESOLVED',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'open'],
      ['menu', 'COLLECT', undefined, 'prompt'],
      ['menu', 'COLLECT', 'other', undefined, 'other'],
      ['toGeneral', 'QUEUE', undefined, 'queue-unresolved'],
      ['toGeneral', 'EVENT', undefined, 'failed:QUEUE_UNRESOLVED'],
    ],
  },
  {
    outcome: null,
    nodeId: 'menu',
    steps: [
      ['greet', 'PLAY', 'next'],
      ['hours', 'CONDITION', 'open'],
      ['menu', 'COLLECT', undefined, 'prompt'],
    ],
  },
];

const STATUS: Record<FlowRunOutcome, string> = {
  QUEUED: 'HANDED_OFF',
  ENDED: 'ENDED',
  TRANSFERRED: 'HANDED_OFF',
  ABANDONED: 'ENDED',
  FAILED: 'FAILED',
};

/** 32 runs, newest first, one every 37 minutes back from `newest`; the pattern repeats over the paths. */
export function sampleRuns(input: {
  flowId: string;
  versionId: string;
  version: number;
  entryId: string;
  newest: number;
}): FlowRunDetail[] {
  const runs: FlowRunDetail[] = [];
  for (let index = 0; index < 32; index += 1) {
    const path = index === 0 ? PATHS[PATHS.length - 1]! : PATHS[(index * 5) % PATHS.length]!;
    // only the newest run may still be in progress
    const shape = path.outcome === null && index > 0 ? PATHS[0]! : path;
    const started = input.newest - index * 37 * 60_000;
    const trace = shape.steps.map(([nodeId, type, port, note, value], position) => ({
      at: new Date(started + position * 4_000).toISOString(),
      nodeId,
      type,
      ...(port ? { port } : {}),
      ...(note ? { note } : {}),
      ...(value !== undefined ? { value } : {}),
    })) as FlowTraceEntry[];
    runs.push({
      id: `00000000-0000-4000-9000-${String(index + 1).padStart(12, '0')}`,
      versionId: input.versionId,
      version: input.version,
      entryKind: 'WEBCHAT_WIDGET',
      entryId: input.entryId,
      status: shape.outcome ? STATUS[shape.outcome] : 'WAITING',
      outcome: shape.outcome,
      nodeId: shape.nodeId,
      failureReason: shape.reason ?? null,
      startedAt: new Date(started).toISOString(),
      endedAt: shape.outcome ? (trace[trace.length - 1]?.at ?? null) : null,
      trace,
      traceDropped: 0,
      valuesHidden: false,
    });
  }
  return runs;
}

export function summarizeRuns(
  runs: readonly FlowRunDetail[],
  query: { days: number; since: string; versionId: string | null },
): FlowRunSummary {
  const outcomes: Record<FlowRunOutcome, number> = {
    QUEUED: 0,
    ENDED: 0,
    TRANSFERRED: 0,
    ABANDONED: 0,
    FAILED: 0,
  };
  const steps = new Map<
    string,
    { nodeId: string; runs: number; ports: Record<string, number>; failures: number }
  >();
  const stopped = new Map<
    string,
    { nodeId: string; outcome: 'ABANDONED' | 'FAILED'; runs: number }
  >();
  let inProgress = 0;
  for (const run of runs) {
    if (run.outcome) outcomes[run.outcome] += 1;
    else inProgress += 1;
    const seen = new Set<string>();
    for (const entry of run.trace) {
      const step = steps.get(entry.nodeId) ?? {
        nodeId: entry.nodeId,
        runs: 0,
        ports: {},
        failures: 0,
      };
      // every count is of runs, as on the server: a run counts once per step, port and failure
      const once = (mark: string) =>
        !seen.has(`${entry.nodeId}|${mark}`) && seen.add(`${entry.nodeId}|${mark}`);
      if (entry.type !== 'EVENT' && once('')) step.runs += 1;
      if (entry.port && once(entry.port))
        step.ports[entry.port] = (step.ports[entry.port] ?? 0) + 1;
      if (entry.type === 'EVENT' && entry.note?.startsWith('failed:') && once('!failed'))
        step.failures += 1;
      steps.set(entry.nodeId, step);
    }
    if ((run.outcome === 'ABANDONED' || run.outcome === 'FAILED') && run.nodeId) {
      const key = `${run.nodeId}:${run.outcome}`;
      const row = stopped.get(key) ?? { nodeId: run.nodeId, outcome: run.outcome, runs: 0 };
      row.runs += 1;
      stopped.set(key, row);
    }
  }
  return {
    ...query,
    total: runs.length,
    inProgress,
    outcomes,
    steps: [...steps.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    stoppedAt: [...stopped.values()].sort(
      (a, b) => b.runs - a.runs || a.nodeId.localeCompare(b.nodeId),
    ),
  };
}
