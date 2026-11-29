/**
 * #1080 — the pure computation of adherence for one published shift (docs/workforce-management.md §8).
 *
 *   adherence   = time the agent's state matched the planned activity (minus what grace forgives) / planned time
 *   conformance = time the agent was signed in and not offline around the shift / planned time
 *
 * A state matches an activity this way (§8.1): Ready, Reserved, Busy and wrap-up are WORK; a Not Ready (BREAK)
 * state counts as the activity its reason is mapped to, or as any planned rest or non-work activity when the
 * reason is not mapped; OFFLINE matches only planned offline work. Every planned boundary (shift start and end,
 * each segment's start and end) has a grace window either side where a mismatch is forgiven (§8.3), but only
 * when the agent signed in during the shift at all.
 */

export type AgentState = 'OFFLINE' | 'AVAILABLE' | 'RESERVED' | 'BUSY' | 'ACW' | 'BREAK';

export interface StateSpan {
  state: AgentState;
  reasonCode: string | null;
  startMs: number;
  endMs: number;
}

export interface PlannedSpan {
  activity: string;
  startMs: number;
  endMs: number;
}

export interface AdherenceSettings {
  graceSec: number;
  exceptionMinSec: number;
}

export const DEFAULT_ADHERENCE_SETTINGS: AdherenceSettings = {
  graceSec: 180,
  exceptionMinSec: 300,
};

/** signed-in time this long before or after a shift still counts toward conformance */
export const CONFORMANCE_WINDOW_MS = 2 * 60 * 60_000;

export interface AdherenceException {
  startMs: number;
  endMs: number;
  expectedActivity: string;
  actualState: AgentState | null;
}

export interface ShiftAdherence {
  scheduledSec: number;
  adherentSec: number;
  workedSec: number;
  exceptions: AdherenceException[];
}

const WORKING: ReadonlySet<AgentState> = new Set(['AVAILABLE', 'RESERVED', 'BUSY', 'ACW']);

export function matches(
  activity: string,
  state: StateSpan | undefined,
  reasonMap: ReadonlyMap<string, string>,
): boolean {
  if (!state) return false;
  if (activity === 'WORK') return WORKING.has(state.state);
  if (state.state === 'OFFLINE') return activity === 'OFFLINE';
  if (state.state !== 'BREAK') return false;
  const mapped = state.reasonCode ? reasonMap.get(state.reasonCode) : undefined;
  return mapped ? mapped === activity : true;
}

function at<T extends { startMs: number; endMs: number }>(spans: readonly T[], ms: number) {
  return spans.find((span) => span.startMs <= ms && ms < span.endMs);
}

export function shiftAdherence(input: {
  startMs: number;
  endMs: number;
  /** segments of the shift; time outside them is WORK */
  segments: readonly PlannedSpan[];
  /** the agent's states, any order, clipped or not */
  states: readonly StateSpan[];
  reasonMap: ReadonlyMap<string, string>;
  settings: AdherenceSettings;
  /** approved time off: neither planned nor missed (docs/workforce-management.md §10 — a gap, not an absence) */
  excluded?: readonly { startMs: number; endMs: number }[];
}): ShiftAdherence {
  const { startMs, endMs, segments, states, reasonMap, settings } = input;
  const excluded = input.excluded ?? [];
  const graceMs = settings.graceSec * 1000;
  const boundaries = [
    startMs,
    endMs,
    ...segments.flatMap((segment) => [segment.startMs, segment.endMs]),
  ];
  const points = new Set<number>([startMs, endMs]);
  const inside = (ms: number) => ms > startMs && ms < endMs;
  for (const boundary of boundaries)
    for (const point of [boundary - graceMs, boundary, boundary + graceMs])
      if (inside(point)) points.add(point);
  for (const span of [...segments, ...states, ...excluded])
    for (const point of [span.startMs, span.endMs]) if (inside(point)) points.add(point);
  const sorted = [...points].sort((left, right) => left - right);

  // grace forgives being a little early or late; it does not turn a day of absence into a few percent
  const showedUp = states.some(
    (span) => span.state !== 'OFFLINE' && span.startMs < endMs && startMs < span.endMs,
  );
  let missedMs = 0;
  let excludedMs = 0;
  const exceptions: AdherenceException[] = [];
  let run: AdherenceException | null = null;
  const closeRun = () => {
    if (run && run.endMs - run.startMs >= settings.exceptionMinSec * 1000) exceptions.push(run);
    run = null;
  };
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const from = sorted[index]!;
    const to = sorted[index + 1]!;
    const middle = from + (to - from) / 2;
    if (at(excluded, middle)) {
      closeRun();
      excludedMs += to - from;
      continue;
    }
    const expected = at(segments, middle)?.activity ?? 'WORK';
    const state = at(states, middle);
    const forgiven =
      showedUp && boundaries.some((boundary) => Math.abs(middle - boundary) < graceMs);
    if (matches(expected, state, reasonMap) || forgiven) {
      closeRun();
      continue;
    }
    missedMs += to - from;
    if (run && run.endMs === from) run.endMs = to;
    else {
      closeRun();
      run = {
        startMs: from,
        endMs: to,
        expectedActivity: expected,
        actualState: state?.state ?? null,
      };
    }
  }
  closeRun();

  const windowStart = startMs - CONFORMANCE_WINDOW_MS;
  const windowEnd = endMs + CONFORMANCE_WINDOW_MS;
  let workedMs = 0;
  for (const span of states) {
    if (span.state === 'OFFLINE') continue;
    workedMs += Math.max(0, Math.min(span.endMs, windowEnd) - Math.max(span.startMs, windowStart));
  }
  const scheduledMs = Math.max(0, endMs - startMs - excludedMs);
  return {
    scheduledSec: Math.round(scheduledMs / 1000),
    adherentSec: Math.round((scheduledMs - Math.min(missedMs, scheduledMs)) / 1000),
    workedSec: Math.round(workedMs / 1000),
    exceptions,
  };
}

/** a percentage with one decimal, or null when nothing was planned */
export function percent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}
