/**
 * Business-hours evaluator for the `CONDITION` node (ADR-042 §5) and the business-hours settings (#1214).
 *
 * Reads the existing `business_hours.weekly` shape: `[{ day, open, close }]` where `day` is
 * 0 = Sunday … 6 = Saturday and times are `HH:mm` in the schedule's IANA timezone.
 * A window whose close is not after its open runs past midnight into the next day.
 * `close` may be `24:00`. Holidays are whole local dates (`YYYY-MM-DD`) that count as closed.
 *
 * Closures (#1214) are read in the same timezone. A closure without times closes whole business days,
 * exactly like a holiday on each of its dates. A closure with times closes that local interval, whatever
 * the weekly windows say.
 */

export interface WeeklyWindow {
  readonly day: number;
  readonly open: string;
  readonly close: string;
}

export interface BusinessClosure {
  /** local date `YYYY-MM-DD`; with `recursYearly` only the month and day are read */
  readonly startDate: string;
  /** the last local date, inclusive */
  readonly endDate: string;
  /** `HH:mm`; omitted together with `endTime` = whole business days */
  readonly startTime?: string;
  /** `HH:mm` or `24:00` */
  readonly endTime?: string;
  readonly recursYearly?: boolean;
}

export interface BusinessHoursSchedule {
  readonly timezone: string;
  readonly weekly: readonly WeeklyWindow[];
  readonly holidays?: readonly string[];
  readonly closures?: readonly BusinessClosure[];
}

export interface BusinessHoursOpenState {
  readonly open: boolean;
  /** the next moment the answer changes; `null` when it does not change within the horizon */
  readonly changesAt: Date | null;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
const MINUTES_PER_DAY = 24 * 60;
const MINUTE_MS = 60_000;

function minutes(time: string): number {
  const [hours, mins] = time.split(':').map(Number);
  return hours! * 60 + mins!;
}

// one formatter per timezone: building one costs far more than using it
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let found = FORMATTERS.get(timezone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    FORMATTERS.set(timezone, found);
  }
  return found;
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m! - 1 && date.getUTCDate() === d;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return isoDate(new Date(Date.UTC(y!, m! - 1, d! + days)));
}

/** The same month and day a year later; 29 February becomes 28 February, as in the database check. */
function plusOneYear(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y! + 1, m!, 0)).getUTCDate();
  return isoDate(new Date(Date.UTC(y! + 1, m! - 1, Math.min(d!, lastDay))));
}

/** Returns a list of problems; an empty list means the closure can be evaluated. */
export function validateBusinessClosure(value: unknown, path = 'closure'): string[] {
  if (!value || typeof value !== 'object') return [`${path} must be an object`];
  const problems: string[] = [];
  const closure = value as Partial<BusinessClosure>;
  const startOk = isCalendarDate(closure.startDate);
  const endOk = isCalendarDate(closure.endDate);
  if (!startOk) problems.push(`${path}.startDate must be YYYY-MM-DD`);
  if (!endOk) problems.push(`${path}.endDate must be YYYY-MM-DD`);
  const datesOk = startOk && endOk;
  if (datesOk && closure.endDate! < closure.startDate!)
    problems.push(`${path}.endDate must not be before startDate`);
  if (closure.startTime !== undefined || closure.endTime !== undefined) {
    const fromOk =
      typeof closure.startTime === 'string' &&
      TIME.test(closure.startTime) &&
      closure.startTime !== '24:00';
    const toOk = typeof closure.endTime === 'string' && TIME.test(closure.endTime);
    if (!fromOk) problems.push(`${path}.startTime must be HH:mm`);
    if (!toOk) problems.push(`${path}.endTime must be HH:mm`);
    if (
      fromOk &&
      toOk &&
      datesOk &&
      closure.startDate === closure.endDate &&
      closure.endTime! <= closure.startTime!
    )
      problems.push(`${path} must end after it starts`);
  }
  if (closure.recursYearly !== undefined && typeof closure.recursYearly !== 'boolean')
    problems.push(`${path}.recursYearly must be a boolean`);
  if (
    closure.recursYearly === true &&
    datesOk &&
    closure.endDate! >= plusOneYear(closure.startDate!)
  )
    problems.push(`${path} that recurs yearly must be shorter than a year`);
  return problems;
}

/** Returns a list of problems; an empty list means the schedule can be evaluated. */
export function validateBusinessHours(value: unknown): string[] {
  const problems: string[] = [];
  if (!value || typeof value !== 'object') return ['schedule must be an object'];
  const schedule = value as Partial<BusinessHoursSchedule>;
  if (typeof schedule.timezone !== 'string' || !isValidTimezone(schedule.timezone))
    problems.push('timezone must be an IANA timezone');
  if (!Array.isArray(schedule.weekly)) {
    problems.push('weekly must be an array');
  } else {
    schedule.weekly.forEach((window, index) => {
      const w = window as Partial<WeeklyWindow> | null;
      if (!w || !Number.isInteger(w.day) || w.day! < 0 || w.day! > 6)
        problems.push(`weekly[${index}].day must be 0-6`);
      if (!w || typeof w.open !== 'string' || !TIME.test(w.open) || w.open === '24:00')
        problems.push(`weekly[${index}].open must be HH:mm`);
      if (!w || typeof w.close !== 'string' || !TIME.test(w.close))
        problems.push(`weekly[${index}].close must be HH:mm`);
      if (w && w.open === w.close && w.open !== undefined)
        problems.push(`weekly[${index}] must not open and close at the same time`);
    });
  }
  if (schedule.holidays !== undefined) {
    if (!Array.isArray(schedule.holidays)) problems.push('holidays must be an array');
    else
      schedule.holidays.forEach((date, index) => {
        if (typeof date !== 'string' || !DATE.test(date))
          problems.push(`holidays[${index}] must be YYYY-MM-DD`);
      });
  }
  if (schedule.closures !== undefined) {
    if (!Array.isArray(schedule.closures)) problems.push('closures must be an array');
    else
      schedule.closures.forEach((closure, index) => {
        problems.push(...validateBusinessClosure(closure, `closures[${index}]`));
      });
  }
  return problems;
}

interface LocalTime {
  readonly date: string;
  readonly previousDate: string;
  readonly weekday: number;
  readonly minute: number;
}

function localTime(at: Date, timezone: string): LocalTime {
  const parts = formatter(timezone).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  return {
    date,
    previousDate: addDays(date, -1),
    weekday: WEEKDAYS[part('weekday')] ?? 0,
    minute: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

/** A whole business day closed by a holiday or by a closure without times. */
function isClosedDay(schedule: BusinessHoursSchedule, date: string): boolean {
  if (schedule.holidays?.includes(date)) return true;
  for (const closure of schedule.closures ?? []) {
    if (closure.startTime !== undefined) continue;
    if (!closure.recursYearly) {
      if (date >= closure.startDate && date <= closure.endDate) return true;
      continue;
    }
    const day = date.slice(5);
    const from = closure.startDate.slice(5);
    const to = closure.endDate.slice(5);
    // a yearly closure that starts late in the year may run into January
    if (from <= to ? day >= from && day <= to : day >= from || day <= to) return true;
  }
  return false;
}

/** Inside the local interval of a closure that has times. */
function isInTimedClosure(schedule: BusinessHoursSchedule, local: LocalTime): boolean {
  const time = `${String(Math.floor(local.minute / 60)).padStart(2, '0')}:${String(local.minute % 60).padStart(2, '0')}`;
  for (const closure of schedule.closures ?? []) {
    if (closure.startTime === undefined || closure.endTime === undefined) continue;
    const yearly = closure.recursYearly === true;
    const key = (date: string, at: string) => `${yearly ? date.slice(5) : date} ${at}`;
    const now = key(local.date, time);
    const from = key(closure.startDate, closure.startTime);
    const to = key(closure.endDate, closure.endTime);
    if (from < to ? now >= from && now < to : yearly && (now >= from || now < to)) return true;
  }
  return false;
}

/**
 * True when `at` falls inside an open window. A window that runs past midnight belongs to the
 * day it opens, so a holiday closes the part of that window after midnight as well.
 */
export function isWithinBusinessHours(schedule: BusinessHoursSchedule, at: Date): boolean {
  const local = localTime(at, schedule.timezone);
  if (isInTimedClosure(schedule, local)) return false;
  const yesterday = (local.weekday + 6) % 7;
  let todayClosed: boolean | undefined;
  let yesterdayClosed: boolean | undefined;
  for (const window of schedule.weekly) {
    const open = minutes(window.open);
    const close = window.close === '24:00' ? MINUTES_PER_DAY : minutes(window.close);
    const overnight = close <= open;
    if (
      window.day === local.weekday &&
      local.minute >= open &&
      (overnight || local.minute < close)
    ) {
      todayClosed ??= isClosedDay(schedule, local.date);
      if (!todayClosed) return true;
    }
    if (overnight && window.day === yesterday && local.minute < close) {
      yesterdayClosed ??= isClosedDay(schedule, local.previousDate);
      if (!yesterdayClosed) return true;
    }
  }
  return false;
}

/** Minutes the zone's clock is ahead of UTC at that moment. */
function offsetMinutes(utcMinute: number, timezone: string): number {
  const local = localTime(new Date(utcMinute * MINUTE_MS), timezone);
  const [y, m, d] = local.date.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!, 0, local.minute) / MINUTE_MS - utcMinute;
}

/** The UTC minute at which the zone's clock shows that date and time; inside a skipped hour, a moment next to it. */
function zonedMinute(date: string, minute: number, timezone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y!, m! - 1, d!, 0, minute) / MINUTE_MS;
  let guess = wall;
  for (let pass = 0; pass < 2; pass += 1) guess = wall - offsetMinutes(guess, timezone);
  return guess;
}

/**
 * Whether the schedule is open at `at` and the next moment that answer changes, for showing
 * "open until 18:00" or "opens Monday 09:00". Looks `horizonDays` ahead.
 */
export function businessHoursOpenState(
  schedule: BusinessHoursSchedule,
  at: Date,
  horizonDays = 60,
): BusinessHoursOpenState {
  const open = isWithinBusinessHours(schedule, at);
  if (schedule.weekly.length === 0) return { open, changesAt: null };
  // the answer can only change at a window edge, a closure edge or midnight
  const edges = new Set<number>([0]);
  const edge = (time: string) => edges.add(time === '24:00' ? 0 : minutes(time));
  for (const window of schedule.weekly) {
    edge(window.open);
    edge(window.close);
  }
  for (const closure of schedule.closures ?? []) {
    if (closure.startTime === undefined || closure.endTime === undefined) continue;
    edge(closure.startTime);
    edge(closure.endTime);
  }
  const stateAt = (minute: number) => isWithinBusinessHours(schedule, new Date(minute * MINUTE_MS));
  // the last minute known to have the same answer as `at`
  let known = Math.floor(at.getTime() / MINUTE_MS);
  const today = localTime(at, schedule.timezone).date;
  for (let day = 0; day <= horizonDays; day += 1) {
    const date = addDays(today, day);
    const candidates = [...edges]
      .map((minute) => zonedMinute(date, minute, schedule.timezone))
      .filter((minute) => minute > known)
      .sort((a, b) => a - b);
    for (const candidate of candidates) {
      if (stateAt(candidate) === open) {
        known = candidate;
        continue;
      }
      // the answer changed in (known, candidate]; a clock change can put it before the candidate
      let before = known;
      let after = candidate;
      while (after - before > 1) {
        const middle = Math.floor((before + after) / 2);
        if (stateAt(middle) === open) before = middle;
        else after = middle;
      }
      return { open, changesAt: new Date(after * MINUTE_MS) };
    }
  }
  return { open, changesAt: null };
}
