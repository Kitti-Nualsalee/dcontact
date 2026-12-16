/**
 * #1202 — the pure computation of one agent's live row (plan §6.4, §8). The board answers three questions:
 * who is out of adherence now, for how long, and how today is going so far. "So far" uses the very same
 * `shiftAdherence` as the daily rows, cut at the current instant, so the live number and the number at the
 * close of the day cannot disagree (acceptance 1 of W3).
 */
import {
  shiftAdherence,
  type AdherenceSettings,
  type AgentState,
  type PlannedSpan,
  type StateSpan,
} from './wfm-adherence-rules.js';

export interface LiveShift {
  instanceId: string;
  siteId: string;
  dateLocal: string;
  startMs: number;
  endMs: number;
  /** segments of the shift; time outside them is WORK */
  segments: readonly PlannedSpan[];
}

export interface LiveInput {
  nowMs: number;
  /** the agent's shifts of today and any night shift still running, any order */
  shifts: readonly LiveShift[];
  /** state spans up to now; an open log has `endMs` = now */
  states: readonly StateSpan[];
  reasonMap: ReadonlyMap<string, string>;
  settings: AdherenceSettings;
  /** approved time off and excused exceptions: neither planned nor missed */
  excluded?: readonly { startMs: number; endMs: number }[];
}

export interface LiveRow {
  state: AgentState | null;
  stateSinceMs: number | null;
  reasonCode: string | null;
  /** the shift running now, else the next one today, else null */
  shift: LiveShift | null;
  /** what the schedule expects right now; null when no shift covers this instant */
  scheduledActivity: string | null;
  inAdherence: boolean;
  /** when the current stretch out of adherence began */
  outSinceMs: number | null;
  scheduledSecToday: number;
  adherentSecToday: number;
}

function at<T extends { startMs: number; endMs: number }>(spans: readonly T[], ms: number) {
  return spans.find((span) => span.startMs <= ms && ms < span.endMs);
}

export function liveRow(input: LiveInput): LiveRow {
  const { nowMs, reasonMap, settings } = input;
  const excluded = input.excluded ?? [];
  const states = [...input.states].sort((left, right) => left.startMs - right.startMs);
  // the last one: a state that starts right now touches the one it replaces
  const current = states.filter((span) => span.startMs <= nowMs && nowMs <= span.endMs).at(-1);
  const shifts = [...input.shifts].sort((left, right) => left.startMs - right.startMs);
  const running = shifts.find((shift) => shift.startMs <= nowMs && nowMs < shift.endMs) ?? null;
  const next = shifts.find((shift) => shift.startMs > nowMs) ?? null;

  let scheduledSecToday = 0;
  let adherentSecToday = 0;
  let outSinceMs: number | null = null;
  for (const shift of shifts) {
    if (shift.startMs >= nowMs) continue;
    // The rest of the shift is excluded rather than cut off: a cut would make "now" a planned boundary with a
    // grace window, forgiving the last minutes of a stretch that is still running. Excluded time is neither
    // planned nor missed, and grace stays where the schedule puts it.
    // exceptionMinSec 0: every stretch is returned, so the one still running tells us since when.
    const result = shiftAdherence({
      startMs: shift.startMs,
      endMs: shift.endMs,
      segments: shift.segments,
      states,
      reasonMap,
      settings: { ...settings, exceptionMinSec: 0 },
      excluded:
        shift.endMs > nowMs ? [...excluded, { startMs: nowMs, endMs: shift.endMs }] : excluded,
    });
    scheduledSecToday += result.scheduledSec;
    adherentSecToday += result.adherentSec;
    if (shift === running) {
      const last = result.exceptions.at(-1);
      if (last && last.endMs === nowMs) outSinceMs = last.startMs;
    }
  }

  const scheduledActivity = running ? (at(running.segments, nowMs)?.activity ?? 'WORK') : null;
  return {
    state: current?.state ?? null,
    stateSinceMs: current?.startMs ?? null,
    reasonCode: current?.reasonCode ?? null,
    shift: running ?? next,
    scheduledActivity,
    inAdherence: outSinceMs === null,
    outSinceMs,
    scheduledSecToday,
    adherentSecToday,
  };
}
