/**
 * #1080 — the pure rules of time off: what a request may look like and when it covers a shift.
 *
 * A request is written in the agent's wall clock: whole days `startDate`..`endDate`, or part of one day with
 * `startLocal`..`endLocal`. It becomes instants only against a site, in that site's time zone, the same way a
 * shift template does (ADR-008 item 4).
 */
import {
  addDays,
  dayNumber,
  isLocalDate,
  isLocalTime,
  minutesOfLocalTime,
  wallClockToUtc,
} from './wfm-time.js';

export interface TimeOffType {
  code: string;
  name: string;
  isPaid: boolean;
  isActive: boolean;
  builtIn: boolean;
}

/** Every tenant has these; it adds its own on top and cannot redefine them. No quota in round one. */
export const BUILT_IN_TIME_OFF_TYPES: readonly TimeOffType[] = [
  { code: 'ANNUAL', name: 'Annual leave', isPaid: true, isActive: true, builtIn: true },
  { code: 'SICK', name: 'Sick leave', isPaid: true, isActive: true, builtIn: true },
  { code: 'PERSONAL', name: 'Personal leave', isPaid: true, isActive: true, builtIn: true },
  { code: 'UNPAID', name: 'Unpaid leave', isPaid: false, isActive: true, builtIn: true },
];

export const TIME_OFF_TYPE_CODE = /^[A-Z][A-Z0-9_]{1,31}$/;
export const TIME_OFF_MAX_DAYS = 61;
export const TIME_OFF_NOTE_MAX = 500;
/** owner 29 Nov 2026: time off may start at most this many days back */
export const TIME_OFF_BACKDATE_DAYS = 30;

export interface TimeOffSpan {
  startDate: string;
  endDate: string;
  /** both set: part of a single day */
  startLocal: string | null;
  endLocal: string | null;
}

export class TimeOffInputError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_INPUT: ${field}`);
    this.name = 'TimeOffInputError';
  }
}

/** Reads the dates and times of a request; the type and the note are read by the service. */
export function parseSpan(input: Record<string, unknown>): TimeOffSpan {
  const { startDate, endDate } = input;
  if (!isLocalDate(startDate)) throw new TimeOffInputError('startDate');
  if (!isLocalDate(endDate)) throw new TimeOffInputError('endDate');
  const days = dayNumber(endDate) - dayNumber(startDate) + 1;
  if (days < 1 || days > TIME_OFF_MAX_DAYS) throw new TimeOffInputError('endDate');
  const startLocal = input.startLocal ?? null;
  const endLocal = input.endLocal ?? null;
  if ((startLocal === null) !== (endLocal === null))
    throw new TimeOffInputError(startLocal === null ? 'startLocal' : 'endLocal');
  if (startLocal !== null) {
    if (!isLocalTime(startLocal)) throw new TimeOffInputError('startLocal');
    if (!isLocalTime(endLocal)) throw new TimeOffInputError('endLocal');
    if (days !== 1) throw new TimeOffInputError('endDate');
    if (minutesOfLocalTime(endLocal as string) <= minutesOfLocalTime(startLocal))
      throw new TimeOffInputError('endLocal');
  }
  return {
    startDate,
    endDate,
    startLocal: startLocal as string | null,
    endLocal: endLocal as string | null,
  };
}

/** The span as instants in a time zone: whole days run from local midnight to the next local midnight. */
export function spanInstants(
  span: TimeOffSpan,
  timeZone: string,
): { startMs: number; endMs: number } {
  if (span.startLocal && span.endLocal)
    return {
      startMs: wallClockToUtc(
        timeZone,
        span.startDate,
        minutesOfLocalTime(span.startLocal),
      ).getTime(),
      endMs: wallClockToUtc(timeZone, span.startDate, minutesOfLocalTime(span.endLocal)).getTime(),
    };
  return {
    startMs: wallClockToUtc(timeZone, span.startDate, 0).getTime(),
    endMs: wallClockToUtc(timeZone, addDays(span.endDate, 1), 0).getTime(),
  };
}

/** Two spans of the same person cover a common moment on the calendar (compared as wall clock, zone free). */
export function spansOverlap(left: TimeOffSpan, right: TimeOffSpan): boolean {
  const a = spanInstants(left, 'UTC');
  const b = spanInstants(right, 'UTC');
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

export const intervalsOverlap = (
  left: { startMs: number; endMs: number },
  right: { startMs: number; endMs: number },
) => left.startMs < right.endMs && right.startMs < left.endMs;
