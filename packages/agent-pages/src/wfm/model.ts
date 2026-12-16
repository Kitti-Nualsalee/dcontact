/**
 * #1073 pure rules of the WFM Console pages: the days of a schedule, the grid of assignments, which cells
 * break a rule, and how an API error reads to the Admin. No React here.
 */
import {
  WfmApiError,
  type AgentState,
  type Assignment,
  type BoardRow,
  type BoardSettings,
  type PlanningGroupHours,
  type ReasonLabel,
  type ScheduleDetail,
  type TimelineView,
  type Violation,
} from './api.js';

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
  | 'invalidColor'
  | 'fairAboveGood'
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
  | 'builtInType'
  | 'groupInactive'
  | 'queueNotFound'
  | 'queueInOtherGroup'
  | 'primaryOverlap'
  | 'exceptionOutsideShift'
  | 'specialDayTaken'
  | 'forecastArchived'
  | 'forecastStatus'
  | 'historyFile'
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
    case 'ACTIVITY_TYPE_BUILT_IN':
      return { key: 'builtInType', field };
    case 'PLANNING_GROUP_INACTIVE':
      return { key: 'groupInactive', field };
    case 'QUEUE_NOT_FOUND':
      return { key: 'queueNotFound', field };
    case 'QUEUE_IN_OTHER_GROUP':
      return { key: 'queueInOtherGroup', field };
    case 'PRIMARY_GROUP_OVERLAP':
      return { key: 'primaryOverlap', field };
    case 'EXCEPTION_OUTSIDE_SHIFT':
      return { key: 'exceptionOutsideShift', field };
    case 'SPECIAL_DAY_TAKEN':
      return { key: 'specialDayTaken', field };
    case 'FORECAST_ARCHIVED':
      return { key: 'forecastArchived' };
    case 'FORECAST_STATUS':
      return { key: 'forecastStatus' };
    case 'HISTORY_FILE_INVALID':
      return { key: 'historyFile', field };
    case 'PROFILE_NOT_FOUND':
    case 'SPECIAL_DAY_NOT_FOUND':
    case 'FORECAST_NOT_FOUND':
    case 'ACTIVITY_TYPE_NOT_FOUND':
    case 'PLANNING_GROUP_NOT_FOUND':
    case 'MEMBER_NOT_FOUND':
    case 'EXCEPTION_NOT_FOUND':
    case 'ALERT_NOT_FOUND':
    case 'SITE_NOT_FOUND':
    case 'SCHEDULE_NOT_FOUND':
    case 'TEMPLATE_NOT_FOUND':
    case 'LABOR_RULE_SET_NOT_FOUND':
      return { key: 'notFound', field };
    case 'INVALID_INPUT':
      if (field === 'timezone') return { key: 'invalidTimezone', field };
      if (field === 'color') return { key: 'invalidColor', field };
      if (field === 'fairPct') return { key: 'fairAboveGood', field };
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

// ───────────────────────────── #1202 live board ─────────────────────────────

/** seconds as "mm:ss", or "h:mm:ss" from one hour on */
export function outDurationText(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(sec % 60)}`
    : `${pad(minutes)}:${pad(sec % 60)}`;
}

/** how long a person has been out, ticking from `outSince`; 0 while in adherence */
export function liveOutSec(row: Pick<BoardRow, 'outSince' | 'inAdherence'>, nowMs: number): number {
  if (row.inAdherence || !row.outSince) return 0;
  return Math.max(0, Math.floor((nowMs - Date.parse(row.outSince)) / 1000));
}

export type PctBand = 'good' | 'fair' | 'low' | 'none';

/** the word next to a percentage: good from `goodPct`, fair from `fairPct`, low below */
export function pctBand(
  pct: number | null,
  settings: Pick<BoardSettings, 'goodPct' | 'fairPct'>,
): PctBand {
  if (pct === null) return 'none';
  if (pct >= settings.goodPct) return 'good';
  if (pct >= settings.fairPct) return 'fair';
  return 'low';
}

export const BOARD_PAGE_SIZE = 50;

export function boardPage<T>(rows: readonly T[], page: number, size = BOARD_PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(1, page), pages);
  return { page: current, pages, rows: rows.slice((current - 1) * size, current * size) };
}

export type BoardStateFilter = 'ALL' | 'OUT' | 'IN' | 'OFF_SCHEDULE' | AgentState | 'NONE';

/** the one rule for "off schedule": the service found no scheduled activity right now (checked before inAdherence) */
export const isOffSchedule = (row: Pick<BoardRow, 'scheduledActivity'>) =>
  row.scheduledActivity === null;

/** rows of the board for the state filter; the server's order (longest out first) is kept */
export function filterBoardRows(rows: readonly BoardRow[], filter: BoardStateFilter): BoardRow[] {
  switch (filter) {
    case 'ALL':
      return [...rows];
    case 'OUT':
      return rows.filter((row) => !isOffSchedule(row) && !row.inAdherence);
    case 'IN':
      return rows.filter((row) => !isOffSchedule(row) && row.inAdherence);
    case 'OFF_SCHEDULE':
      return rows.filter((row) => isOffSchedule(row) && row.state !== null);
    case 'NONE':
      return rows.filter((row) => row.state === null);
    default:
      return rows.filter((row) => row.state === filter);
  }
}

const BUILT_IN_COLOR: Record<string, string> = {
  WORK: 'var(--dc-activity-work)',
  BREAK: 'var(--dc-activity-break)',
  LUNCH: 'var(--dc-activity-lunch)',
  TRAINING: 'var(--dc-activity-training)',
  MEETING: 'var(--dc-activity-meeting)',
  OFFLINE: 'var(--dc-activity-off)',
};

/** a built-in activity is a design token; a custom one its own `#rrggbb`, or the neutral token */
export function activityColor(code: string, customColors: ReadonlyMap<string, string | null>) {
  return BUILT_IN_COLOR[code] ?? customColors.get(code) ?? 'var(--dc-activity-off)';
}

/** a Not Ready reason in the reader's language */
export function reasonName(label: ReasonLabel, locale: string): string {
  return locale === 'en' ? label.en : label.th;
}

/** the colour of an agent state in the actual-state bar */
export function stateColor(state: AgentState): string {
  switch (state) {
    case 'AVAILABLE':
      return 'var(--dc-activity-work)';
    case 'RESERVED':
      return 'var(--dc-activity-lunch)';
    case 'BUSY':
      return 'var(--dc-activity-meeting)';
    case 'ACW':
      return 'var(--dc-activity-training)';
    case 'BREAK':
      return 'var(--dc-activity-break)';
    case 'OFFLINE':
      return 'var(--dc-activity-off)';
    default:
      return 'var(--dc-activity-work)';
  }
}

export interface BarSpan {
  startMs: number;
  endMs: number;
}

/** position of a span inside a window as percentages; null when it lies outside */
export function barGeometry(
  span: BarSpan,
  windowStartMs: number,
  windowEndMs: number,
): { left: number; width: number } | null {
  const total = windowEndMs - windowStartMs;
  if (total <= 0) return null;
  const start = Math.max(span.startMs, windowStartMs);
  const end = Math.min(span.endMs, windowEndMs);
  if (end <= start) return null;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return {
    left: round(((start - windowStartMs) / total) * 100),
    width: round(((end - start) / total) * 100),
  };
}

const HOUR_MS = 60 * 60_000;

/** the hours a day's bars cover: every shift and state of the view, whole hours, at least two */
export function timelineWindow(
  view: Pick<TimelineView, 'shifts' | 'states'>,
  nowMs: number,
): { startMs: number; endMs: number } | null {
  const starts: number[] = [];
  const ends: number[] = [];
  for (const shift of view.shifts) {
    starts.push(Date.parse(shift.startUtc));
    ends.push(Date.parse(shift.endUtc));
  }
  for (const state of view.states) {
    starts.push(Date.parse(state.startUtc));
    ends.push(state.endUtc ? Date.parse(state.endUtc) : nowMs);
  }
  if (!starts.length) return null;
  const startMs = Math.floor(Math.min(...starts) / HOUR_MS) * HOUR_MS;
  const endMs = Math.max(Math.ceil(Math.max(...ends) / HOUR_MS) * HOUR_MS, startMs + 2 * HOUR_MS);
  return { startMs, endMs };
}

/** whole-hour marks inside a window, thinned so that at most `max` show */
export function hourTicks(startMs: number, endMs: number, max = 12): number[] {
  const all: number[] = [];
  for (let at = startMs; at <= endMs; at += HOUR_MS) all.push(at);
  const step = Math.max(1, Math.ceil(all.length / max));
  return all.filter((_, index) => index % step === 0);
}

/** offset in ms of a zone from UTC at an instant */
function zoneOffsetMs(timeZone: string, atMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(atMs));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(atMs / 1000) * 1000;
}

/** "2027-01-04T09:30" on the wall clock of a zone as an ISO instant; null when it is not a valid time */
export function zonedToUtcIso(local: string, timeZone: string | null): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(local);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match.map(Number) as number[];
  const wall = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  if (new Date(wall).getUTCDate() !== day) return null;
  const zone = timeZone ?? 'UTC';
  try {
    // the offset at the guess, then at the corrected instant (crosses a DST change at most once)
    let at = wall - zoneOffsetMs(zone, wall);
    at = wall - zoneOffsetMs(zone, at);
    return new Date(at).toISOString();
  } catch {
    return null;
  }
}

// ───────────────────────────── #1202 planning groups and activity types ─────────────────────────────

export const HEX_COLOR = /^#[0-9a-f]{6}$/;
export const isHexColor = (value: string) => HEX_COLOR.test(value);

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface HoursDraftRow {
  weekday: number;
  open: boolean;
  openLocal: string;
  closeLocal: string;
}

/** seven rows Sunday … Saturday from what is saved; a day without an entry is closed */
export function hoursDraft(hours: readonly PlanningGroupHours[]): HoursDraftRow[] {
  return Array.from({ length: 7 }, (_, weekday) => {
    const found = hours.find((item) => item.weekday === weekday);
    return {
      weekday,
      open: found !== undefined,
      openLocal: found?.openLocal ?? '08:00',
      closeLocal: found?.closeLocal ?? '17:00',
    };
  });
}

/** the weekdays that are open, or the index of the first row that cannot be saved */
export function hoursPayload(
  rows: readonly HoursDraftRow[],
): { ok: true; hours: PlanningGroupHours[] } | { ok: false; index: number; field: string } {
  const hours: PlanningGroupHours[] = [];
  for (const [index, row] of rows.entries()) {
    if (!row.open) continue;
    if (!CLOCK.test(row.openLocal)) return { ok: false, index, field: 'openLocal' };
    if (
      !(CLOCK.test(row.closeLocal) || row.closeLocal === '24:00') ||
      row.closeLocal <= row.openLocal
    )
      return { ok: false, index, field: 'closeLocal' };
    hours.push({ weekday: row.weekday, openLocal: row.openLocal, closeLocal: row.closeLocal });
  }
  return { ok: true, hours };
}
