/**
 * #1214: rules of the Business hours page that do not depend on React.
 *
 * The API validates everything again; these checks only tell the Admin what is wrong before saving.
 * A time field cannot show `24:00`, so midnight at the end of a day is written `00:00` in a draft
 * and turned back into `24:00` when the draft is sent.
 */
import {
  BusinessHoursApiError,
  type Closure,
  type ClosureInput,
  type ClosureSet,
  type ClosureSetInput,
  type Schedule,
  type ScheduleInput,
  type WeeklyWindow,
} from './api.js';

/** the week as it is read on the page: Monday first, Sunday last */
export const DAY_ORDER: readonly number[] = [1, 2, 3, 4, 5, 6, 0];
export const NAME_MAX = 80;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MIDNIGHT = '00:00';
const DAY_END = '24:00';

let lastKey = 0;
/** a React key for a row that has no id yet */
export const draftKey = () => `draft-${(lastKey += 1)}`;

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

// ───────────────────────────── schedules ─────────────────────────────

export interface WindowDraft {
  key: string;
  open: string;
  /** `00:00` = midnight at the end of the day */
  close: string;
}

export interface ScheduleDraft {
  name: string;
  timezone: string;
  active: boolean;
  closureSetId: string | null;
  /** windows per day of the week (0 = Sunday … 6 = Saturday), in the order they are shown */
  days: Record<number, WindowDraft[]>;
}

const emptyDays = (): Record<number, WindowDraft[]> =>
  Object.fromEntries(DAY_ORDER.map((day) => [day, [] as WindowDraft[]]));

export function scheduleDraft(schedule: Schedule): ScheduleDraft {
  const days = emptyDays();
  for (const window of [...schedule.weekly].sort((a, b) => a.open.localeCompare(b.open)))
    days[window.day]?.push({
      key: draftKey(),
      open: window.open,
      close: window.close === DAY_END ? MIDNIGHT : window.close,
    });
  return {
    name: schedule.name,
    timezone: schedule.timezone,
    active: schedule.status === 'ACTIVE',
    closureSetId: schedule.closureSetId,
    days,
  };
}

/** a new schedule starts as office hours on weekdays, ready to use once it is saved */
export function newScheduleDraft(timezone: string): ScheduleDraft {
  const days = emptyDays();
  for (const day of [1, 2, 3, 4, 5])
    days[day] = [{ key: draftKey(), open: '09:00', close: '18:00' }];
  return { name: '', timezone, active: true, closureSetId: null, days };
}

export function scheduleInput(draft: ScheduleDraft): ScheduleInput {
  const weekly: WeeklyWindow[] = [];
  for (const day of [0, 1, 2, 3, 4, 5, 6])
    for (const window of draft.days[day] ?? [])
      weekly.push({
        day,
        open: window.open,
        close: window.close === MIDNIGHT ? DAY_END : window.close,
      });
  return {
    name: draft.name.trim(),
    timezone: draft.timezone,
    weekly,
    status: draft.active ? 'ACTIVE' : 'DRAFT',
    closureSetId: draft.closureSetId,
  };
}

export const sameSchedule = (a: ScheduleDraft, b: ScheduleDraft) =>
  JSON.stringify(scheduleInput(a)) === JSON.stringify(scheduleInput(b));

export type WindowProblem = 'timeRequired' | 'sameTime' | 'overlap';

export interface ScheduleProblems {
  name?: 'nameRequired';
  /** by the window's `key` */
  windows: Record<string, WindowProblem>;
}

/** the minutes of the day a window covers; one that is not after its opening runs past midnight */
function span(window: WindowDraft): [number, number] {
  const open = minutes(window.open);
  const close = minutes(window.close);
  return [open, close > open ? close : close + 24 * 60];
}

export function scheduleProblems(draft: ScheduleDraft): ScheduleProblems {
  const problems: ScheduleProblems = { windows: {} };
  const name = draft.name.trim();
  if (!name || name.length > NAME_MAX) problems.name = 'nameRequired';
  for (const day of DAY_ORDER) {
    const windows = draft.days[day] ?? [];
    const complete: WindowDraft[] = [];
    for (const window of windows) {
      if (!TIME.test(window.open) || !TIME.test(window.close))
        problems.windows[window.key] = 'timeRequired';
      // 00:00–00:00 is the whole day (the closing 00:00 is sent as 24:00); any other equal pair is refused
      else if (window.open === window.close && window.open !== MIDNIGHT)
        problems.windows[window.key] = 'sameTime';
      else complete.push(window);
    }
    // two windows of the same day that share a minute are almost always a typing mistake
    const sorted = [...complete].sort((a, b) => span(a)[0] - span(b)[0]);
    for (let index = 1; index < sorted.length; index += 1)
      if (span(sorted[index]!)[0] < span(sorted[index - 1]!)[1])
        problems.windows[sorted[index]!.key] = 'overlap';
  }
  return problems;
}

export const hasScheduleProblems = (problems: ScheduleProblems) =>
  problems.name !== undefined || Object.keys(problems.windows).length > 0;

/** copies one day's windows to every other day that is open */
export function applyToOpenDays(draft: ScheduleDraft, from: number): ScheduleDraft {
  const source = draft.days[from] ?? [];
  const days = { ...draft.days };
  for (const day of DAY_ORDER)
    if (day !== from && (draft.days[day]?.length ?? 0) > 0)
      days[day] = source.map((window) => ({ ...window, key: draftKey() }));
  return { ...draft, days };
}

export interface WeeklyGroup {
  from: number;
  to: number;
  windows: { open: string; close: string }[];
}

/** consecutive days with the same windows, for one line in the list: Mon–Fri 09:00–18:00 */
export function weeklySummary(weekly: readonly WeeklyWindow[]): WeeklyGroup[] {
  const groups: (WeeklyGroup & { signature: string })[] = [];
  for (const day of DAY_ORDER) {
    const windows = weekly
      .filter((window) => window.day === day)
      .map(({ open, close }) => ({ open, close }))
      .sort((a, b) => a.open.localeCompare(b.open));
    if (!windows.length) continue;
    const signature = JSON.stringify(windows);
    const last = groups[groups.length - 1];
    const follows = last !== undefined && DAY_ORDER.indexOf(last.to) + 1 === DAY_ORDER.indexOf(day);
    if (last && follows && last.signature === signature) last.to = day;
    else groups.push({ from: day, to: day, windows, signature });
  }
  return groups.map(({ from, to, windows }) => ({ from, to, windows }));
}

// ───────────────────────────── closures ─────────────────────────────

export interface ClosureDraft {
  key: string;
  name: string;
  startDate: string;
  endDate: string;
  allDay: boolean;
  startTime: string;
  /** on the day it starts, `00:00` = midnight at the end of that day */
  endTime: string;
  recursYearly: boolean;
}

export interface ClosureSetDraft {
  name: string;
  closures: ClosureDraft[];
}

function isCalendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m! - 1 && date.getUTCDate() === d;
}

const iso = (date: Date) => date.toISOString().slice(0, 10);

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return iso(new Date(Date.UTC(y!, m! - 1, d! + days)));
}

/** the same month and day a year later; 29 February becomes 28 February, as at the API */
function plusOneYear(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y! + 1, m!, 0)).getUTCDate();
  return iso(new Date(Date.UTC(y! + 1, m! - 1, Math.min(d!, lastDay))));
}

export function closureDraft(closure: Closure | ClosureInput): ClosureDraft {
  const allDay = closure.startTime === null || closure.endTime === null;
  let endDate = closure.endDate;
  let endTime = closure.endTime ?? '';
  // the end of a later day is the start of the day after it: the same moment, and a time field can show it
  if (endTime === DAY_END) {
    endTime = MIDNIGHT;
    if (endDate !== closure.startDate) endDate = addDays(endDate, 1);
  }
  return {
    key: draftKey(),
    name: closure.name,
    startDate: closure.startDate,
    endDate,
    allDay,
    startTime: closure.startTime ?? '',
    endTime,
    recursYearly: closure.recursYearly,
  };
}

export function newClosureDraft(date: string): ClosureDraft {
  return {
    key: draftKey(),
    name: '',
    startDate: date,
    endDate: date,
    allDay: true,
    startTime: '',
    endTime: '',
    recursYearly: false,
  };
}

export const closureSetDraft = (set: ClosureSet): ClosureSetDraft => ({
  name: set.name,
  closures: sortClosures(set.closures.map(closureDraft)),
});

export function closureInput(draft: ClosureDraft): ClosureInput {
  const sameDay = draft.startDate === draft.endDate;
  return {
    name: draft.name.trim(),
    startDate: draft.startDate,
    endDate: draft.endDate,
    startTime: draft.allDay ? null : draft.startTime,
    endTime: draft.allDay ? null : sameDay && draft.endTime === MIDNIGHT ? DAY_END : draft.endTime,
    recursYearly: draft.recursYearly,
  };
}

export const closureSetInput = (draft: ClosureSetDraft): ClosureSetInput => ({
  name: draft.name.trim(),
  closures: draft.closures.map(closureInput),
});

export const sameClosureSet = (a: ClosureSetDraft, b: ClosureSetDraft) =>
  JSON.stringify(closureSetInput(a)) === JSON.stringify(closureSetInput(b));

export type ClosureProblem =
  | 'nameRequired'
  | 'dateRequired'
  | 'endBeforeStart'
  | 'timeRequired'
  | 'endNotAfterStart'
  | 'yearlyTooLong';

export function closureProblem(draft: ClosureDraft): ClosureProblem | undefined {
  const name = draft.name.trim();
  if (!name || name.length > NAME_MAX) return 'nameRequired';
  if (!isCalendarDate(draft.startDate) || !isCalendarDate(draft.endDate)) return 'dateRequired';
  if (draft.endDate < draft.startDate) return 'endBeforeStart';
  if (!draft.allDay) {
    if (!TIME.test(draft.startTime) || !TIME.test(draft.endTime)) return 'timeRequired';
    const end = closureInput(draft).endTime!;
    if (draft.startDate === draft.endDate && end <= draft.startTime) return 'endNotAfterStart';
  }
  if (draft.recursYearly && draft.endDate >= plusOneYear(draft.startDate)) return 'yearlyTooLong';
  return undefined;
}

export interface ClosureSetProblems {
  name?: 'nameRequired';
  /** by the closure's `key` */
  closures: Record<string, ClosureProblem>;
}

export function closureSetProblems(draft: ClosureSetDraft): ClosureSetProblems {
  const problems: ClosureSetProblems = { closures: {} };
  const name = draft.name.trim();
  if (!name || name.length > NAME_MAX) problems.name = 'nameRequired';
  for (const closure of draft.closures) {
    const problem = closureProblem(closure);
    if (problem) problems.closures[closure.key] = problem;
  }
  return problems;
}

export const hasClosureSetProblems = (problems: ClosureSetProblems) =>
  problems.name !== undefined || Object.keys(problems.closures).length > 0;

/**
 * Thai public holidays that fall on the same date every year. Holidays set by the lunar calendar
 * (Makha Bucha, Visakha Bucha, Asalha Bucha, Buddhist Lent) and substitution days move every year,
 * so the Admin adds those by hand.
 */
export const THAI_FIXED_HOLIDAYS = [
  { id: 'newYear', month: 1, day: 1, days: 1 },
  { id: 'chakri', month: 4, day: 6, days: 1 },
  { id: 'songkran', month: 4, day: 13, days: 3 },
  { id: 'labour', month: 5, day: 1, days: 1 },
  { id: 'coronation', month: 5, day: 4, days: 1 },
  { id: 'queenBirthday', month: 6, day: 3, days: 1 },
  { id: 'kingBirthday', month: 7, day: 28, days: 1 },
  { id: 'mothersDay', month: 8, day: 12, days: 1 },
  { id: 'kingBhumibolMemorial', month: 10, day: 13, days: 1 },
  { id: 'chulalongkorn', month: 10, day: 23, days: 1 },
  { id: 'fathersDay', month: 12, day: 5, days: 1 },
  { id: 'constitution', month: 12, day: 10, days: 1 },
  { id: 'newYearsEve', month: 12, day: 31, days: 1 },
] as const;

export type ThaiHolidayId = (typeof THAI_FIXED_HOLIDAYS)[number]['id'];

const pad = (value: number) => String(value).padStart(2, '0');

/** closures in the order of the calendar: by month and day, then by year, then by name */
export function sortClosures(closures: readonly ClosureDraft[]): ClosureDraft[] {
  return [...closures].sort(
    (a, b) =>
      a.startDate.slice(5).localeCompare(b.startDate.slice(5)) ||
      a.startDate.localeCompare(b.startDate) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * Adds the fixed-date Thai holidays that the set does not have yet, as whole days that recur every year.
 * A holiday counts as there when yearly whole-day closures already cover each of its days.
 */
export function withThaiHolidays(
  draft: ClosureSetDraft,
  year: number,
  nameOf: (id: ThaiHolidayId) => string,
  room = Number.POSITIVE_INFINITY,
): { draft: ClosureSetDraft; added: number } {
  const covered = new Set<string>();
  for (const closure of draft.closures) {
    if (!closure.recursYearly || !closure.allDay) continue;
    if (!isCalendarDate(closure.startDate) || !isCalendarDate(closure.endDate)) continue;
    // a yearly closure is shorter than a year, so the walk is bounded
    for (let date = closure.startDate, n = 0; date <= closure.endDate && n < 366; n += 1) {
      covered.add(date.slice(5));
      date = addDays(date, 1);
    }
  }
  const added: ClosureDraft[] = [];
  for (const holiday of THAI_FIXED_HOLIDAYS) {
    if (added.length >= room) break;
    const startDate = `${year}-${pad(holiday.month)}-${pad(holiday.day)}`;
    const days = Array.from({ length: holiday.days }, (_, n) => addDays(startDate, n).slice(5));
    if (days.every((day) => covered.has(day))) continue;
    added.push({
      ...newClosureDraft(startDate),
      name: nameOf(holiday.id),
      endDate: addDays(startDate, holiday.days - 1),
      recursYearly: true,
    });
  }
  return {
    draft: { ...draft, closures: sortClosures([...draft.closures, ...added]) },
    added: added.length,
  };
}

/** the closure that comes next on or after `today` (a local date), with the date it starts on */
export function nextClosure(
  closures: readonly Closure[],
  today: string,
): { closure: Closure; date: string } | undefined {
  let best: { closure: Closure; date: string } | undefined;
  const year = Number(today.slice(0, 4));
  for (const closure of closures) {
    let date: string | undefined;
    if (!closure.recursYearly) {
      // one that has started and not ended yet counts as today
      if (closure.endDate >= today) date = closure.startDate < today ? today : closure.startDate;
    } else {
      // read by month and day, as the flow reads it: 29 February only exists in a leap year
      const from = closure.startDate.slice(5);
      const to = closure.endDate.slice(5);
      for (const candidate of [year - 1, year, year + 1]) {
        let start = `${candidate}-${from}`;
        if (!isDate(start)) start = `${candidate}-03-01`;
        let end = `${to < from ? candidate + 1 : candidate}-${to}`;
        if (!isDate(end)) end = shiftToYear(end, Number(end.slice(0, 4)));
        if (end < today || end < start) continue;
        date = start < today ? today : start;
        break;
      }
    }
    if (date !== undefined && (!best || date < best.date)) best = { closure, date };
  }
  return best;
}

function isDate(value: string): boolean {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDate() === d;
}

function shiftToYear(date: string, year: number): string {
  const [, m, d] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, m!, 0)).getUTCDate();
  return `${year}-${pad(m!)}-${pad(Math.min(d!, lastDay))}`;
}

/** today's date on this device, as `YYYY-MM-DD` */
export function localToday(now = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// ───────────────────────────── shared ─────────────────────────────

/** whether two moments fall on the same calendar day in a time zone */
export function sameLocalDay(a: Date, b: Date, timezone: string): boolean {
  try {
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return day.format(a) === day.format(b);
  } catch {
    return false;
  }
}

/** the moment the answer changes, read in the schedule's time zone: the time alone when it is today */
export function changeMoment(
  changesAt: string,
  now: Date,
  timezone: string,
  locale: string,
): string {
  const at = new Date(changesAt);
  const today = sameLocalDay(at, now, timezone);
  const options: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(today ? {} : { weekday: 'short', day: 'numeric', month: 'short' }),
  };
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: timezone }).format(at);
  } catch {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(at);
  }
}

const API_ERRORS = new Set([
  'VALIDATION_FAILED',
  'NOT_FOUND',
  'FORBIDDEN',
  'REVISION_CONFLICT',
  'NAME_TAKEN',
  'IN_USE',
  'LIMIT_REACHED',
  'NETWORK',
]);

export type BusinessHoursErrorKey =
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'REVISION_CONFLICT'
  | 'NAME_TAKEN'
  | 'IN_USE'
  | 'LIMIT_REACHED'
  | 'NETWORK'
  | 'STATUS_IN_USE'
  | 'SIGNED_OUT'
  | 'UNAVAILABLE'
  | 'UNKNOWN';

/** which message explains a failed call, and the field it is about when the API names one */
export function businessHoursError(error: unknown): { key: BusinessHoursErrorKey; field?: string } {
  if (!(error instanceof BusinessHoursApiError)) return { key: 'UNKNOWN' };
  const field = error.field;
  if (error.status === 401) return { key: 'SIGNED_OUT' };
  // a schedule that a published flow reads cannot go back to a draft
  if (error.code === 'VALIDATION_FAILED' && field === 'status')
    return { key: 'STATUS_IN_USE', field };
  if (error.code && API_ERRORS.has(error.code))
    return { key: error.code as BusinessHoursErrorKey, ...(field ? { field } : {}) };
  if (error.status === 403) return { key: 'FORBIDDEN' };
  // the routes exist only where the deployment turned flows on
  if (error.status === 404) return { key: 'UNAVAILABLE' };
  return { key: 'UNKNOWN' };
}
