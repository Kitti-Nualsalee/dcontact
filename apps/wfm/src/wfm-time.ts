/**
 * #1073 — wall clock and timezone arithmetic for WFM (ADR-008 item 4).
 *
 * Templates and draft shifts are site wall clock; a UTC instant is derived only when a schedule is checked or
 * published. Nothing here assumes a day has 24 hours: every conversion goes through the IANA zone rules of
 * `Intl`. A local time that does not exist (spring forward) resolves to the instant after the gap; a local time
 * that happens twice (fall back) resolves to its first occurrence.
 */

const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 24 * 60 * 60_000;

/** True for an IANA zone id such as `Asia/Bangkok`; offsets (`+07:00`) and abbreviations are refused. */
export function isIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  if (value !== 'UTC' && !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function isLocalDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = LOCAL_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function isLocalTime(value: unknown): value is string {
  return typeof value === 'string' && LOCAL_TIME.test(value);
}

/** Days since the epoch of a calendar date; the calendar has no timezone. */
export function dayNumber(localDate: string): number {
  const match = LOCAL_DATE.exec(localDate);
  if (!match) throw new Error('invalid local date');
  return Math.round(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS);
}

export function dateOfDayNumber(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(localDate: string, days: number): string {
  return dateOfDayNumber(dayNumber(localDate) + days);
}

/** The Monday that starts the ISO week of a calendar date. */
export function weekStart(localDate: string): string {
  const day = dayNumber(localDate);
  // 1970-01-01 was a Thursday: day 0 is weekday 3 when Monday is 0
  const weekday = (((day + 3) % 7) + 7) % 7;
  return dateOfDayNumber(day - weekday);
}

export function minutesOfLocalTime(localTime: string): number {
  const match = LOCAL_TIME.exec(localTime);
  if (!match) throw new Error('invalid local time');
  return Number(match[1]) * 60 + Number(match[2]);
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** Offset of the zone at an instant, in milliseconds east of UTC. */
function offsetMs(timeZone: string, instantMs: number): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const wall = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
  return wall - Math.floor(instantMs / 1000) * 1000;
}

/**
 * The UTC instant of a wall clock reading in a zone. `minutes` counts from local midnight of `localDate` and
 * may pass 1440: a shift that starts 22:00 and lasts 9 hours ends at minute 1860, which is 07:00 on the next
 * calendar date whatever happens to the clocks in between.
 */
export function wallClockToUtc(timeZone: string, localDate: string, minutes: number): Date {
  const wall = dayNumber(localDate) * DAY_MS + minutes * 60_000;
  const before = offsetMs(timeZone, wall - DAY_MS);
  const after = offsetMs(timeZone, wall + DAY_MS);
  const valid = [before, after]
    .map((offset) => ({ offset, instant: wall - offset }))
    .filter((candidate) => offsetMs(timeZone, candidate.instant) === candidate.offset)
    .map((candidate) => candidate.instant);
  if (valid.length) return new Date(Math.min(...valid));
  // no candidate: the reading falls in a gap (clocks jump forward). Every reading in the gap maps to the instant
  // the clocks moved, so the conversion never runs backwards: 02:30 and 03:00 on a spring-forward night in New
  // York are both 07:00Z, never 07:30Z then 07:00Z.
  return new Date(transitionBetween(timeZone, wall - after, wall - before));
}

/** The first instant in (from, to] whose offset differs from the offset at `from`, to the minute. */
function transitionBetween(timeZone: string, from: number, to: number): number {
  const start = offsetMs(timeZone, from);
  let low = from;
  let high = to;
  while (high - low > 60_000) {
    const middle = low + Math.floor((high - low) / 120_000) * 60_000;
    if (offsetMs(timeZone, middle) === start) low = middle;
    else high = middle;
  }
  return high;
}

/** #1222 the wall clock a zone shows at an instant, as minutes from local midnight (0–1439). */
export function localMinutesAt(timeZone: string, instant: Date): number {
  const wall = instant.getTime() + offsetMs(timeZone, instant.getTime());
  return Math.floor((((wall % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);
}

/** The calendar date a zone shows at an instant. */
export function localDateAt(timeZone: string, instant: Date): string {
  return new Date(instant.getTime() + offsetMs(timeZone, instant.getTime()))
    .toISOString()
    .slice(0, 10);
}
