/**
 * #1278 — the arithmetic of the intraday page (plan §6.4, §8), without a database: how far today is from its
 * forecast, what the rest of the day looks like when the same miss goes on, who is really on the floor, and the
 * stretches ahead that are short of people or have some to spare.
 */
import { INTERVAL_MS, type CoverageShift } from './wfm-forecast-rules.js';

export interface Span {
  startMs: number;
  endMs: number;
}

/**
 * The forecast counts as this many contacts of evidence, so the first few contacts of the morning do not swing the
 * whole day: with 5 contacts where 2.5 were expected the factor is 1.2, not 2
 */
export const REFORECAST_PRIOR = 10;
export const REFORECAST_MIN = 0.5;
export const REFORECAST_MAX = 2;

const clampFactor = (value: number) => Math.min(REFORECAST_MAX, Math.max(REFORECAST_MIN, value));

export interface MeasuredSlot {
  forecastVolume: number;
  forecastAhtSec: number;
  actualVolume: number;
  handled: number;
  /** 0 = nothing answered in the interval has ended yet */
  actualAhtSec: number;
}

export interface ReforecastFactors {
  volume: number;
  aht: number;
}

/** What to multiply the rest of the day by, from the intervals measured so far */
export function reforecastFactors(slots: readonly MeasuredSlot[]): ReforecastFactors {
  let actual = 0;
  let forecast = 0;
  let actualSec = 0;
  let forecastSec = 0;
  let contacts = 0;
  for (const slot of slots) {
    actual += slot.actualVolume;
    forecast += slot.forecastVolume;
    if (slot.handled > 0 && slot.actualAhtSec > 0 && slot.forecastAhtSec > 0) {
      contacts += slot.handled;
      actualSec += slot.handled * slot.actualAhtSec;
      forecastSec += slot.handled * slot.forecastAhtSec;
    }
  }
  const volume = clampFactor((actual + REFORECAST_PRIOR) / (forecast + REFORECAST_PRIOR));
  if (contacts === 0) return { volume, aht: 1 };
  const prior = (REFORECAST_PRIOR * forecastSec) / contacts;
  return { volume, aht: clampFactor((actualSec + prior) / (forecastSec + prior)) };
}

/** The spans in time order with the overlapping and touching ones joined */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const merged: Span[] = [];
  for (const span of [...spans].sort((left, right) => left.startMs - right.startMs)) {
    if (span.endMs <= span.startMs) continue;
    const last = merged.at(-1);
    if (last && span.startMs <= last.endMs) last.endMs = Math.max(last.endMs, span.endMs);
    else merged.push({ startMs: span.startMs, endMs: span.endMs });
  }
  return merged;
}

/** One person's working spans as coverage reads them: from the first to the last, away in between */
export function presenceOf(spans: readonly Span[]): CoverageShift | undefined {
  const merged = mergeSpans(spans);
  const first = merged[0];
  const last = merged.at(-1);
  if (!first || !last) return undefined;
  return {
    startMs: first.startMs,
    endMs: last.endMs,
    away: merged.slice(1).map((span, index) => ({
      startMs: merged[index]!.endMs,
      endMs: span.startMs,
    })),
  };
}

export type GapKind = 'SHORT' | 'OVER';

export interface StaffingGap {
  kind: GapKind;
  startMs: number;
  endMs: number;
  /** the largest shortage (negative) or the spare people every interval has (positive) */
  net: number;
  /** the most spare people of an interval in it; equals `net` for a shortage */
  netMax: number;
}

/** one spare person is the slack of rounding up, not a surplus to act on */
export const SURPLUS_MIN = 2;
export const SURPLUS_MIN_INTERVALS = 2;

/**
 * The stretches from the current interval on where people are short (any shortage) or spare (two or more people for
 * half an hour). The worst shortage comes first, then the largest surplus; intervals that need nobody belong to none.
 */
export function staffingGaps(
  slots: readonly { startMs: number; required: number; net: number }[],
): StaffingGap[] {
  const gaps: (StaffingGap & { size: number; count: number })[] = [];
  let current: (typeof gaps)[number] | undefined;
  for (const slot of slots) {
    const kind: GapKind | null =
      slot.required <= 0 ? null : slot.net < 0 ? 'SHORT' : slot.net >= SURPLUS_MIN ? 'OVER' : null;
    if (kind === null) {
      current = undefined;
      continue;
    }
    if (!current || current.kind !== kind || current.endMs !== slot.startMs) {
      current = {
        kind,
        startMs: slot.startMs,
        endMs: slot.startMs,
        net: slot.net,
        netMax: slot.net,
        size: 0,
        count: 0,
      };
      gaps.push(current);
    }
    current.endMs = slot.startMs + INTERVAL_MS;
    current.net = Math.min(current.net, slot.net);
    current.netMax = kind === 'OVER' ? Math.max(current.netMax, slot.net) : current.net;
    current.size += Math.abs(slot.net);
    current.count += 1;
  }
  return gaps
    .filter((gap) => gap.kind === 'SHORT' || gap.count >= SURPLUS_MIN_INTERVALS)
    .sort(
      (left, right) =>
        Number(left.kind === 'OVER') - Number(right.kind === 'OVER') ||
        right.size - left.size ||
        left.startMs - right.startMs,
    )
    .map(({ kind, startMs, endMs, net, netMax }) => ({ kind, startMs, endMs, net, netMax }));
}
