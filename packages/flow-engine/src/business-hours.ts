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
/** `Asia/Bangkok` and `asia/bangkok` are the same zone under two keys, so the cache has a ceiling */
const FORMATTERS_MAX = 128;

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
    if (FORMATTERS.size >= FORMATTERS_MAX) FORMATTERS.clear();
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

/** A date range to compare as text: whole dates, or `MM-DD` when it recurs yearly. */
interface PreparedRange {
  readonly yearly: boolean;
  readonly from: string;
  readonly to: string;
}

/** The schedule with everything that does not depend on the moment worked out once. */
interface Prepared {
  readonly timezone: string;
  readonly windows: readonly {
    readonly day: number;
    readonly open: number;
    readonly close: number;
    readonly overnight: boolean;
  }[];
  readonly holidays: ReadonlySet<string>;
  /** closures without times: `from` and `to` are dates */
  readonly closedDays: readonly PreparedRange[];
  /** closures with times: `from` and `to` are `date HH:mm` */
  readonly closedTimes: readonly PreparedRange[];
  /** local minutes at which a closure with times starts or ends, by date (or `MM-DD` when yearly) */
  readonly closureEdges: ReadonlyMap<string, readonly number[]>;
}

function prepare(schedule: BusinessHoursSchedule): Prepared {
  const closedDays: PreparedRange[] = [];
  const closedTimes: PreparedRange[] = [];
  const closureEdges = new Map<string, number[]>();
  const edge = (day: string, time: string) => {
    // 24:00 is midnight of the next day, which every day checks anyway
    if (time !== '24:00') closureEdges.set(day, [...(closureEdges.get(day) ?? []), minutes(time)]);
  };
  for (const closure of schedule.closures ?? []) {
    const yearly = closure.recursYearly === true;
    const from = yearly ? closure.startDate.slice(5) : closure.startDate;
    const to = yearly ? closure.endDate.slice(5) : closure.endDate;
    if (closure.startTime === undefined || closure.endTime === undefined) {
      closedDays.push({ yearly, from, to });
      continue;
    }
    closedTimes.push({
      yearly,
      from: `${from} ${closure.startTime}`,
      to: `${to} ${closure.endTime}`,
    });
    edge(from, closure.startTime);
    edge(to, closure.endTime);
  }
  return {
    timezone: schedule.timezone,
    windows: schedule.weekly.map((window) => {
      const open = minutes(window.open);
      const close = window.close === '24:00' ? MINUTES_PER_DAY : minutes(window.close);
      return { day: window.day, open, close, overnight: close <= open };
    }),
    holidays: new Set(schedule.holidays ?? []),
    closedDays,
    closedTimes,
    closureEdges,
  };
}

/** A whole business day closed by a holiday or by a closure without times. */
function isClosedDay(plan: Prepared, date: string): boolean {
  if (plan.holidays.has(date)) return true;
  const day = date.slice(5);
  for (const closure of plan.closedDays) {
    if (!closure.yearly) {
      if (date >= closure.from && date <= closure.to) return true;
      continue;
    }
    // a yearly closure that starts late in the year may run into January
    if (
      closure.from <= closure.to
        ? day >= closure.from && day <= closure.to
        : day >= closure.from || day <= closure.to
    )
      return true;
  }
  return false;
}

/** Inside the local interval of a closure that has times. */
function isInTimedClosure(plan: Prepared, local: LocalTime): boolean {
  if (plan.closedTimes.length === 0) return false;
  const time = `${String(Math.floor(local.minute / 60)).padStart(2, '0')}:${String(local.minute % 60).padStart(2, '0')}`;
  const dated = `${local.date} ${time}`;
  const everyYear = `${local.date.slice(5)} ${time}`;
  for (const closure of plan.closedTimes) {
    const now = closure.yearly ? everyYear : dated;
    if (
      closure.from < closure.to
        ? now >= closure.from && now < closure.to
        : closure.yearly && (now >= closure.from || now < closure.to)
    )
      return true;
  }
  return false;
}

function isOpenAt(plan: Prepared, local: LocalTime): boolean {
  if (isInTimedClosure(plan, local)) return false;
  const yesterday = (local.weekday + 6) % 7;
  let todayClosed: boolean | undefined;
  let yesterdayClosed: boolean | undefined;
  for (const window of plan.windows) {
    if (
      window.day === local.weekday &&
      local.minute >= window.open &&
      (window.overnight || local.minute < window.close)
    ) {
      todayClosed ??= isClosedDay(plan, local.date);
      if (!todayClosed) return true;
    }
    if (window.overnight && window.day === yesterday && local.minute < window.close) {
      yesterdayClosed ??= isClosedDay(plan, local.previousDate);
      if (!yesterdayClosed) return true;
    }
  }
  return false;
}

/**
 * True when `at` falls inside an open window. A window that runs past midnight belongs to the
 * day it opens, so a holiday closes the part of that window after midnight as well.
 */
export function isWithinBusinessHours(schedule: BusinessHoursSchedule, at: Date): boolean {
  return isOpenAt(prepare(schedule), localTime(at, schedule.timezone));
}

/** Minutes the zone's clock is ahead of UTC at that moment. */
function offsetMinutes(utcMinute: number, timezone: string): number {
  const local = localTime(new Date(utcMinute * MINUTE_MS), timezone);
  const [y, m, d] = local.date.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!, 0, local.minute) / MINUTE_MS - utcMinute;
}

/** The local minutes of that date at which the answer can change: midnight, window edges, closure edges. */
function edgesOn(plan: Prepared, date: string, weekday: number): number[] {
  const edges = new Set<number>([0]);
  const yesterday = (weekday + 6) % 7;
  for (const window of plan.windows) {
    if (window.day === weekday) {
      edges.add(window.open);
      if (!window.overnight && window.close < MINUTES_PER_DAY) edges.add(window.close);
    }
    if (window.overnight && window.day === yesterday) edges.add(window.close);
  }
  for (const minute of plan.closureEdges.get(date) ?? []) edges.add(minute);
  for (const minute of plan.closureEdges.get(date.slice(5)) ?? []) edges.add(minute);
  return [...edges].sort((a, b) => a - b);
}

/**
 * Whether the schedule is open at `at` and the next moment that answer changes, for showing
 * "open until 18:00" or "opens Monday 09:00". Looks `horizonDays` ahead.
 *
 * The answer can only change at midnight, at a window edge, at the start or end of a closure with times,
 * or when the zone's clock changes, so only those moments are checked.
 */
export function businessHoursOpenState(
  schedule: BusinessHoursSchedule,
  at: Date,
  horizonDays = 60,
): BusinessHoursOpenState {
  const zone = schedule.timezone;
  const plan = prepare(schedule);
  const here = localTime(at, zone);
  const open = isOpenAt(plan, here);
  if (plan.windows.length === 0) return { open, changesAt: null };
  const now = Math.floor(at.getTime() / MINUTE_MS);
  const change = (minute: number) => ({ open, changesAt: new Date(minute * MINUTE_MS) });
  // the zone's offset at each UTC midnight around the days that are looked at
  const offsets = new Map<number, number>();
  const offsetAt = (minute: number) => {
    let found = offsets.get(minute);
    if (found === undefined) {
      found = offsetMinutes(minute, zone);
      offsets.set(minute, found);
    }
    return found;
  };
  for (let index = 0; index <= horizonDays; index += 1) {
    const date = addDays(here.date, index);
    const [y, m, d] = date.split('-').map(Number);
    const wall = Date.UTC(y!, m! - 1, d!) / MINUTE_MS;
    const weekday = new Date(wall * MINUTE_MS).getUTCDay();
    const edges = edgesOn(plan, date, weekday);
    // every moment of the local day lies between these four UTC midnights, whatever the zone
    const grid = [wall - MINUTES_PER_DAY, wall, wall + MINUTES_PER_DAY, wall + 2 * MINUTES_PER_DAY];
    const around = new Set(grid.map(offsetAt));
    if (around.size === 1) {
      // no clock change near this day: the local time of each moment is known without asking the zone
      const offset = offsetAt(wall);
      const previousDate = addDays(date, -1);
      for (const minute of edges) {
        const moment = wall + minute - offset;
        if (moment > now && isOpenAt(plan, { date, previousDate, weekday, minute }) !== open)
          return change(moment);
      }
      continue;
    }
    // a clock change nearby: a local time may happen twice or not at all, and the change itself is an edge
    const moments = new Set<number>();
    for (const minute of edges)
      for (const offset of around) {
        const moment = wall + minute - offset;
        if (offsetMinutes(moment, zone) === offset) moments.add(moment);
      }
    for (let point = 0; point < grid.length - 1; point += 1) {
      let before = grid[point]!;
      let after = grid[point + 1]!;
      if (offsetAt(before) === offsetAt(after)) continue;
      const old = offsetAt(before);
      while (after - before > 1) {
        const middle = Math.floor((before + after) / 2);
        if (offsetMinutes(middle, zone) === old) before = middle;
        else after = middle;
      }
      if (localTime(new Date(after * MINUTE_MS), zone).date === date) moments.add(after);
    }
    for (const moment of [...moments].sort((a, b) => a - b))
      if (moment > now && isOpenAt(plan, localTime(new Date(moment * MINUTE_MS), zone)) !== open)
        return change(moment);
  }
  return { open, changesAt: null };
}
