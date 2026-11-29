/**
 * #1073 pure rules of the WFM Console pages: the days of a schedule, the grid of assignments, which cells
 * break a rule, and how an API error reads to the Admin. No React here.
 */
import { WfmApiError, type Assignment, type ScheduleDetail, type Violation } from './api.js';

const DAY_MS = 24 * 60 * 60_000;
const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
const dateOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

export const SCHEDULE_MAX_DAYS = 28;
export const ASSIGNMENT_BATCH_MAX = 500;

export function addDays(date: string, days: number): string {
  return dateOf(dayNumber(date) + days);
}

/** every calendar date from start to end, inclusive */
export function periodDays(start: string, end: string): string[] {
  const days: string[] = [];
  for (let day = dayNumber(start); day <= dayNumber(end); day += 1) days.push(dateOf(day));
  return days;
}

/** 0 = Monday … 6 = Sunday */
export function weekday(date: string): number {
  return (((dayNumber(date) + 3) % 7) + 7) % 7;
}

export const cellKey = (userId: string, dateLocal: string) => `${userId}|${dateLocal}`;

export function assignmentGrid(assignments: readonly Assignment[]): Map<string, Assignment> {
  return new Map(assignments.map((item) => [cellKey(item.userId, item.dateLocal), item]));
}

/**
 * Where a violation shows in the grid. A daily rule marks its own cell; a weekly rule (dated on its Monday)
 * marks the agent's row for that week, which the grid shows on every assigned day of that week.
 */
export const WEEKLY_RULES: ReadonlySet<Violation['code']> = new Set([
  'MAX_HOURS_PER_WEEK',
  'MIN_DAYS_OFF_PER_WEEK',
]);

export function violationsByCell(
  detail: Pick<ScheduleDetail, 'violations' | 'assignments'>,
): Map<string, Violation[]> {
  const cells = new Map<string, Violation[]>();
  const add = (key: string, violation: Violation) => {
    const list = cells.get(key);
    if (list) list.push(violation);
    else cells.set(key, [violation]);
  };
  for (const violation of detail.violations) {
    if (!WEEKLY_RULES.has(violation.code)) {
      add(cellKey(violation.userId, violation.dateLocal), violation);
      continue;
    }
    const monday = dayNumber(violation.dateLocal);
    for (const assignment of detail.assignments) {
      const day = dayNumber(assignment.dateLocal);
      if (assignment.userId === violation.userId && day >= monday && day < monday + 7)
        add(cellKey(assignment.userId, assignment.dateLocal), violation);
    }
  }
  return cells;
}

/** pending edits of the grid, applied over the saved assignments; `null` clears a cell */
export type PendingChanges = ReadonlyMap<string, string | null>;

export function pendingList(pending: PendingChanges) {
  return [...pending].map(([key, templateId]) => {
    const [userId, dateLocal] = key.split('|') as [string, string];
    return { userId, dateLocal, templateId };
  });
}

/** an edit that puts back what is saved is no edit */
export function withChange(
  pending: PendingChanges,
  saved: ReadonlyMap<string, Assignment>,
  key: string,
  templateId: string | null,
): Map<string, string | null> {
  const next = new Map(pending);
  if ((saved.get(key)?.templateId ?? null) === templateId) next.delete(key);
  else next.set(key, templateId);
  return next;
}

/** "07:00–16:00" of a template shape, with the end past midnight marked "+1" */
export function shiftWindow(startLocal: string, durationMin: number): string {
  const [hours, minutes] = startLocal.split(':').map(Number) as [number, number];
  const end = hours * 60 + minutes + durationMin;
  const pad = (value: number) => String(value).padStart(2, '0');
  const endText = `${pad(Math.floor((end % 1440) / 60))}:${pad(end % 60)}`;
  return `${startLocal}–${endText}${end >= 1440 ? ` +${Math.floor(end / 1440)}` : ''}`;
}

/** minutes as hours with up to two decimals, e.g. 540 → "9", 450 → "7.5" */
export function hoursText(minutes: number): string {
  return String(Math.round((minutes / 60) * 100) / 100);
}

export type WfmErrorKey =
  | 'nameTaken'
  | 'codeTaken'
  | 'timezoneLocked'
  | 'invalidTimezone'
  | 'invalidInput'
  | 'invalidRules'
  | 'invalidSegments'
  | 'periodOverlap'
  | 'periodTooLong'
  | 'periodBackwards'
  | 'dateOutside'
  | 'timeOffNotOpen'
  | 'selfDecision'
  | 'hasViolations'
  | 'changed'
  | 'notFound'
  | 'siteInactive'
  | 'templateInactive'
  | 'agentGone'
  | 'forbidden'
  | 'signedOut'
  | 'failed';

/** what the Admin is told about a refused request; `field` is the input to point at, when there is one */
export function wfmErrorKey(error: unknown): { key: WfmErrorKey; field?: string } {
  if (!(error instanceof WfmApiError)) return { key: 'failed' };
  const field = error.field;
  switch (error.code) {
    case 'NAME_TAKEN':
      return { key: 'nameTaken', field };
    case 'CODE_TAKEN':
      return { key: 'codeTaken', field };
    case 'INVALID_LABOR_RULES':
      return { key: 'invalidRules', field };
    case 'INVALID_SEGMENTS':
      return { key: 'invalidSegments', field };
    case 'SCHEDULE_PERIOD_OVERLAP':
      return { key: 'periodOverlap', field };
    case 'TIME_OFF_NOT_OPEN':
    case 'TIME_OFF_NOT_FOUND':
      return { key: 'timeOffNotOpen' };
    case 'SELF_DECISION':
      return { key: 'selfDecision' };
    case 'FORBIDDEN':
      return { key: 'forbidden' };
    case 'DATE_OUTSIDE_PERIOD':
      return { key: 'dateOutside', field };
    case 'SCHEDULE_HAS_VIOLATIONS':
      return { key: 'hasViolations' };
    case 'VERSION_CONFLICT':
      return { key: 'changed' };
    case 'SITE_INACTIVE':
      return { key: 'siteInactive', field };
    case 'TEMPLATE_INACTIVE':
      return { key: 'templateInactive', field };
    case 'AGENT_NOT_FOUND':
      return { key: 'agentGone', field };
    case 'SITE_NOT_FOUND':
    case 'SCHEDULE_NOT_FOUND':
    case 'TEMPLATE_NOT_FOUND':
    case 'LABOR_RULE_SET_NOT_FOUND':
      return { key: 'notFound', field };
    case 'INVALID_INPUT':
      if (field === 'timezone') return { key: 'invalidTimezone', field };
      if (field === 'periodEnd') return { key: 'periodTooLong', field };
      return { key: 'invalidInput', field };
    default:
      if (error.status === 401) return { key: 'signedOut' };
      if (error.status === 403) return { key: 'forbidden' };
      return { key: 'failed' };
  }
}

/** a time zone the browser knows; the server checks again */
export function isIanaTimezone(value: string): boolean {
  if (!value || /^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value === 'UTC' || value.includes('/');
  } catch {
    return false;
  }
}

/** zones offered in the site form: the browser's list when it has one, the common ones otherwise */
export function timezoneOptions(): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] })
    .supportedValuesOf;
  const list = supported ? supported('timeZone') : [];
  return list.length
    ? list
    : ['Asia/Bangkok', 'Asia/Singapore', 'Asia/Jakarta', 'Asia/Manila', 'Asia/Tokyo', 'UTC'];
}

export type ShiftBand = 'day' | 'mid' | 'eve' | 'night';

/**
 * the colour family of a shift from its start on the wall clock (docs/plans/1073-ux.md): 05:00–09:59 day,
 * 10:00–12:59 mid, 13:00–17:59 eve, otherwise night. Identity only; the code is always written too.
 */
export function shiftBand(startLocal: string): ShiftBand {
  const hour = Number(startLocal.slice(0, 2));
  if (hour >= 5 && hour < 10) return 'day';
  if (hour >= 10 && hour < 13) return 'mid';
  if (hour >= 13 && hour < 18) return 'eve';
  return 'night';
}

/** #1080 the approved time off of a person that covers a calendar date, if any */
export function timeOffOn<T extends { userId: string; startDate: string; endDate: string }>(
  timeOff: readonly T[],
  userId: string,
  date: string,
): T | undefined {
  return timeOff.find(
    (item) => item.userId === userId && item.startDate <= date && date <= item.endDate,
  );
}

/** #1080 adherence summed per person over a range: weighted by planned time, not an average of days */
export function adherenceByPerson<
  T extends {
    userId: string;
    userName: string;
    scheduledSec: number;
    adherentSec: number;
    workedSec: number;
  },
>(days: readonly T[]) {
  const people = new Map<
    string,
    {
      userId: string;
      userName: string;
      scheduledSec: number;
      adherentSec: number;
      workedSec: number;
      days: number;
    }
  >();
  for (const day of days) {
    const person = people.get(day.userId) ?? {
      userId: day.userId,
      userName: day.userName,
      scheduledSec: 0,
      adherentSec: 0,
      workedSec: 0,
      days: 0,
    };
    person.scheduledSec += day.scheduledSec;
    person.adherentSec += day.adherentSec;
    person.workedSec += day.workedSec;
    person.days += 1;
    people.set(day.userId, person);
  }
  const pct = (part: number, whole: number) =>
    whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
  return [...people.values()]
    .map((person) => ({
      ...person,
      adherencePct: pct(person.adherentSec, person.scheduledSec),
      conformancePct: pct(person.workedSec, person.scheduledSec),
    }))
    .sort(
      (left, right) =>
        (left.adherencePct ?? 101) - (right.adherencePct ?? 101) ||
        left.userName.localeCompare(right.userName),
    );
}
