/**
 * #1073 — the pure rules of WFM W1: what a labor rule set, a shift template and a schedule may look like.
 *
 * Labor rules are tenant data (ADR-008 item 5), never constants in code: every key is optional and a rule that
 * is absent is simply not checked. Two shifts of one agent overlapping is the only rule that needs no data.
 */
import { addDays, dayNumber, minutesOfLocalTime, wallClockToUtc, weekStart } from './wfm-time.js';

/** #1202 how staffing counts an activity and how the board colours it (plan §5.1) */
export const ACTIVITY_CATEGORIES = [
  'PRODUCTIVE',
  'NON_PRODUCTIVE',
  'BREAK',
  'MEAL',
  'OUT_OF_OFFICE',
  'EXCEPTION',
] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];
export const ACTIVITY_COLOR = /^#[0-9a-f]{6}$/;

export interface ActivityType {
  code: string;
  name: string;
  isPaid: boolean;
  /** true exactly when `category` is PRODUCTIVE; kept for the staffing rules of W1 */
  isProductive: boolean;
  builtIn: boolean;
  category: ActivityCategory;
  /** `#rrggbb`; a built-in type's colour is the design token of the same name in the screens */
  color: string | null;
  /** false: time in this activity is neither adherent nor missed (e.g. an excused outage) */
  countsAdherence: boolean;
  /** W6: an agent may move or add this activity in their own day */
  agentEditable: boolean;
  payrollCode: string | null;
  /** optimistic lock of a tenant's own type; a built-in has none */
  version: number | null;
}

const builtIn = (
  code: string,
  name: string,
  isPaid: boolean,
  category: ActivityCategory,
  color: string,
): ActivityType => ({
  code,
  name,
  isPaid,
  isProductive: category === 'PRODUCTIVE',
  builtIn: true,
  category,
  color,
  countsAdherence: true,
  agentEditable: false,
  payrollCode: null,
  version: null,
});

/** The set every tenant has; a tenant adds its own on top and cannot redefine these. */
export const BUILT_IN_ACTIVITY_TYPES: readonly ActivityType[] = [
  builtIn('WORK', 'Work', true, 'PRODUCTIVE', '#0f766e'),
  builtIn('BREAK', 'Break', true, 'BREAK', '#94a3b8'),
  builtIn('LUNCH', 'Lunch', false, 'MEAL', '#f59e0b'),
  builtIn('TRAINING', 'Training', true, 'NON_PRODUCTIVE', '#8b5cf6'),
  builtIn('MEETING', 'Meeting', true, 'NON_PRODUCTIVE', '#0ea5e9'),
  builtIn('OFFLINE', 'Offline work', true, 'OUT_OF_OFFICE', '#e2e8f0'),
];

/** Activities that count as rest for the break rule. */
const REST_ACTIVITIES = new Set(['BREAK', 'LUNCH']);

export const ACTIVITY_CODE = /^[A-Z][A-Z0-9_]{1,31}$/;
export const TEMPLATE_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
export const SHIFT_MIN_MINUTES = 15;
export const SHIFT_MAX_MINUTES = 24 * 60;
export const SHIFT_MAX_SEGMENTS = 12;
export const SCHEDULE_MAX_DAYS = 28;

export interface LaborRules {
  maxHoursPerDay?: number;
  maxHoursPerWeek?: number;
  minRestBetweenShiftsHours?: number;
  maxConsecutiveWorkDays?: number;
  minDaysOffPerWeek?: number;
  breakAfterHours?: number;
  minBreakMinutes?: number;
  /** stored for the night-shift fairness of later phases; nothing checks it yet */
  nightShiftStartLocal?: string;
  overtimePolicy?: { allowed: boolean; maxHoursPerWeek?: number };
}

export interface ShiftSegment {
  activity: string;
  offsetMin: number;
  durationMin: number;
}

export class WfmRuleError extends Error {
  constructor(
    readonly code: 'INVALID_LABOR_RULES' | 'INVALID_SEGMENTS',
    readonly field: string,
  ) {
    super(`${code}: ${field}`);
    this.name = 'WfmRuleError';
  }
}

const NUMERIC_RULES: Record<string, { min: number; max: number; integer?: boolean }> = {
  maxHoursPerDay: { min: 1, max: 24 },
  maxHoursPerWeek: { min: 1, max: 168 },
  minRestBetweenShiftsHours: { min: 0, max: 48 },
  maxConsecutiveWorkDays: { min: 1, max: 28, integer: true },
  minDaysOffPerWeek: { min: 0, max: 6, integer: true },
  breakAfterHours: { min: 1, max: 24 },
  minBreakMinutes: { min: 0, max: 480, integer: true },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Reads a labor rule set as stored or as sent; an unknown key is refused so a typo cannot silently disable a rule. */
export function parseLaborRules(value: unknown): LaborRules {
  if (!isRecord(value)) throw new WfmRuleError('INVALID_LABOR_RULES', 'rules');
  const rules: LaborRules = {};
  for (const [key, raw] of Object.entries(value)) {
    const numeric = NUMERIC_RULES[key];
    if (numeric) {
      if (
        typeof raw !== 'number' ||
        !Number.isFinite(raw) ||
        raw < numeric.min ||
        raw > numeric.max ||
        (numeric.integer && !Number.isInteger(raw))
      )
        throw new WfmRuleError('INVALID_LABOR_RULES', key);
      (rules as Record<string, number>)[key] = raw;
    } else if (key === 'nightShiftStartLocal') {
      if (typeof raw !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw))
        throw new WfmRuleError('INVALID_LABOR_RULES', key);
      rules.nightShiftStartLocal = raw;
    } else if (key === 'overtimePolicy') {
      if (!isRecord(raw) || typeof raw.allowed !== 'boolean')
        throw new WfmRuleError('INVALID_LABOR_RULES', 'overtimePolicy.allowed');
      const extra = Object.keys(raw).find(
        (name) => name !== 'allowed' && name !== 'maxHoursPerWeek',
      );
      if (extra) throw new WfmRuleError('INVALID_LABOR_RULES', `overtimePolicy.${extra}`);
      const hours = raw.maxHoursPerWeek;
      if (
        hours !== undefined &&
        (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0 || hours > 168)
      )
        throw new WfmRuleError('INVALID_LABOR_RULES', 'overtimePolicy.maxHoursPerWeek');
      rules.overtimePolicy = {
        allowed: raw.allowed,
        ...(hours !== undefined ? { maxHoursPerWeek: hours } : {}),
      };
    } else {
      throw new WfmRuleError('INVALID_LABOR_RULES', key);
    }
  }
  // a minimum break with no length of work it applies after would never be checked
  if (rules.minBreakMinutes !== undefined && rules.breakAfterHours === undefined)
    throw new WfmRuleError('INVALID_LABOR_RULES', 'breakAfterHours');
  return rules;
}

/**
 * Reads the segments of a shift: each lies inside the shift, none overlaps another, and every activity is one
 * the tenant knows. Time not covered by a segment is WORK. Returned in start order.
 */
export function parseSegments(
  value: unknown,
  durationMin: number,
  knownActivities: ReadonlySet<string>,
): ShiftSegment[] {
  if (!Array.isArray(value) || value.length > SHIFT_MAX_SEGMENTS)
    throw new WfmRuleError('INVALID_SEGMENTS', 'segments');
  const segments = value.map((raw, index) => {
    if (!isRecord(raw)) throw new WfmRuleError('INVALID_SEGMENTS', `segments.${index}`);
    const { activity, offsetMin, durationMin: length } = raw;
    if (typeof activity !== 'string' || !knownActivities.has(activity))
      throw new WfmRuleError('INVALID_SEGMENTS', `segments.${index}.activity`);
    if (typeof offsetMin !== 'number' || !Number.isInteger(offsetMin) || offsetMin < 0)
      throw new WfmRuleError('INVALID_SEGMENTS', `segments.${index}.offsetMin`);
    if (
      typeof length !== 'number' ||
      !Number.isInteger(length) ||
      length < 1 ||
      offsetMin + length > durationMin
    )
      throw new WfmRuleError('INVALID_SEGMENTS', `segments.${index}.durationMin`);
    return { activity, offsetMin, durationMin: length };
  });
  segments.sort((left, right) => left.offsetMin - right.offsetMin);
  for (let index = 1; index < segments.length; index += 1) {
    const previous = segments[index - 1]!;
    if (segments[index]!.offsetMin < previous.offsetMin + previous.durationMin)
      throw new WfmRuleError('INVALID_SEGMENTS', `segments.${index}.offsetMin`);
  }
  return segments;
}

/** A shift as the checks see it, whether it is a draft assignment or a shift already published elsewhere. */
export interface PlannedShift {
  userId: string;
  /** the site-local calendar date the shift belongs to */
  dateLocal: string;
  startMs: number;
  endMs: number;
  /** minutes that count toward the hour limits (unpaid segments excluded) */
  paidMin: number;
  /** longest stretch of the shift with no BREAK or LUNCH, in minutes */
  longestStretchMin: number;
  restMin: number;
  /** true for a shift published by another schedule: it is context, never reported on its own */
  external: boolean;
}

/** Turns a wall clock shift into the absolute times and totals the checks need. */
export function planShift(input: {
  userId: string;
  dateLocal: string;
  timeZone: string;
  startLocal: string;
  durationMin: number;
  segments: readonly ShiftSegment[];
  paidActivities: ReadonlySet<string>;
}): PlannedShift {
  const startMin = minutesOfLocalTime(input.startLocal);
  const at = (offsetMin: number) =>
    wallClockToUtc(input.timeZone, input.dateLocal, startMin + offsetMin).getTime();
  const startMs = at(0);
  const endMs = at(input.durationMin);
  // hours are elapsed time, the same as for a published shift: a night across a clock change counts 8 or 10 h
  let unpaidMs = 0;
  let rest = 0;
  let longest = 0;
  let cursor = 0;
  for (const segment of input.segments) {
    if (!input.paidActivities.has(segment.activity))
      unpaidMs += at(segment.offsetMin + segment.durationMin) - at(segment.offsetMin);
    if (REST_ACTIVITIES.has(segment.activity)) {
      rest += segment.durationMin;
      longest = Math.max(longest, segment.offsetMin - cursor);
      cursor = segment.offsetMin + segment.durationMin;
    }
  }
  longest = Math.max(longest, input.durationMin - cursor);
  return {
    userId: input.userId,
    dateLocal: input.dateLocal,
    startMs,
    endMs,
    paidMin: Math.round((endMs - startMs - unpaidMs) / 60_000),
    longestStretchMin: longest,
    restMin: rest,
    external: false,
  };
}

export type ViolationCode =
  | 'SHIFT_OVERLAP'
  | 'MIN_REST_BETWEEN_SHIFTS'
  | 'MAX_HOURS_PER_DAY'
  | 'MAX_HOURS_PER_WEEK'
  | 'MAX_CONSECUTIVE_WORK_DAYS'
  | 'MIN_DAYS_OFF_PER_WEEK'
  | 'BREAK_REQUIRED'
  /** the whole shift falls in the hour the clocks skip: it would have no length */
  | 'SHIFT_IN_CLOCK_GAP'
  /** #1080 the shift covers approved time off of the same person */
  | 'ON_TIME_OFF';

export interface Violation {
  code: ViolationCode;
  userId: string;
  /** the date of the shift that breaks the rule (for weekly rules, the Monday of that week) */
  dateLocal: string;
  /** the limit of the rule and the value found, in the unit of the rule */
  limit?: number;
  actual?: number;
}

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Every hard rule a set of shifts breaks. A week is Monday to Sunday of the site calendar. A daily hour limit
 * is not checked when the rule set allows overtime: the excess is overtime and the weekly limit, raised by the
 * weekly overtime allowance, is what bounds it.
 */
export function findViolations(shifts: readonly PlannedShift[], rules: LaborRules): Violation[] {
  const violations: Violation[] = [];
  const byUser = new Map<string, PlannedShift[]>();
  for (const shift of shifts) {
    const list = byUser.get(shift.userId);
    if (list) list.push(shift);
    else byUser.set(shift.userId, [shift]);
  }
  const overtime = rules.overtimePolicy?.allowed === true;
  const weeklyLimit =
    rules.maxHoursPerWeek === undefined
      ? undefined
      : rules.maxHoursPerWeek + (overtime ? (rules.overtimePolicy?.maxHoursPerWeek ?? 0) : 0);

  for (const [userId, list] of byUser) {
    list.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);

    for (let index = 0; index < list.length; index += 1) {
      const shift = list[index]!;
      const previous = list[index - 1];
      if (previous && !(shift.external && previous.external)) {
        const reported = shift.external ? previous : shift;
        if (shift.startMs < previous.endMs) {
          violations.push({ code: 'SHIFT_OVERLAP', userId, dateLocal: reported.dateLocal });
        } else if (rules.minRestBetweenShiftsHours !== undefined) {
          const restHours = (shift.startMs - previous.endMs) / 3_600_000;
          if (restHours < rules.minRestBetweenShiftsHours)
            violations.push({
              code: 'MIN_REST_BETWEEN_SHIFTS',
              userId,
              dateLocal: reported.dateLocal,
              limit: rules.minRestBetweenShiftsHours,
              actual: round(restHours),
            });
        }
      }
      if (shift.external) continue;
      if (shift.endMs <= shift.startMs)
        violations.push({ code: 'SHIFT_IN_CLOCK_GAP', userId, dateLocal: shift.dateLocal });
      if (rules.breakAfterHours !== undefined) {
        const needsBreak = shift.longestStretchMin > rules.breakAfterHours * 60;
        const shortBreak =
          shift.endMs - shift.startMs > rules.breakAfterHours * 3_600_000 &&
          shift.restMin < (rules.minBreakMinutes ?? 0);
        if (needsBreak || shortBreak)
          violations.push({
            code: 'BREAK_REQUIRED',
            userId,
            dateLocal: shift.dateLocal,
            ...(needsBreak
              ? { limit: rules.breakAfterHours, actual: round(shift.longestStretchMin / 60) }
              : { limit: rules.minBreakMinutes ?? 0, actual: shift.restMin }),
          });
      }
    }

    // daily hours add up every shift of the agent on that site date, wherever it was published
    if (!overtime && rules.maxHoursPerDay !== undefined) {
      const days = new Map<string, { paidMin: number; own: boolean }>();
      for (const shift of list) {
        const day = days.get(shift.dateLocal) ?? { paidMin: 0, own: false };
        day.paidMin += shift.paidMin;
        day.own ||= !shift.external;
        days.set(shift.dateLocal, day);
      }
      for (const [dateLocal, day] of days)
        if (day.own && day.paidMin > rules.maxHoursPerDay * 60)
          violations.push({
            code: 'MAX_HOURS_PER_DAY',
            userId,
            dateLocal,
            limit: rules.maxHoursPerDay,
            actual: round(day.paidMin / 60),
          });
    }

    // weekly rules: only weeks that hold at least one shift of this schedule are reported
    const weeks = new Map<string, { paidMin: number; days: Set<string>; own: boolean }>();
    for (const shift of list) {
      const key = weekStart(shift.dateLocal);
      const week = weeks.get(key) ?? { paidMin: 0, days: new Set<string>(), own: false };
      week.paidMin += shift.paidMin;
      week.days.add(shift.dateLocal);
      week.own ||= !shift.external;
      weeks.set(key, week);
    }
    for (const [monday, week] of weeks) {
      if (!week.own) continue;
      if (weeklyLimit !== undefined && week.paidMin > weeklyLimit * 60)
        violations.push({
          code: 'MAX_HOURS_PER_WEEK',
          userId,
          dateLocal: monday,
          limit: weeklyLimit,
          actual: round(week.paidMin / 60),
        });
      if (rules.minDaysOffPerWeek !== undefined && 7 - week.days.size < rules.minDaysOffPerWeek)
        violations.push({
          code: 'MIN_DAYS_OFF_PER_WEEK',
          userId,
          dateLocal: monday,
          limit: rules.minDaysOffPerWeek,
          actual: 7 - week.days.size,
        });
    }

    if (rules.maxConsecutiveWorkDays !== undefined) {
      const own = new Set(list.filter((shift) => !shift.external).map((shift) => shift.dateLocal));
      const days = [...new Set(list.map((shift) => shift.dateLocal))].sort();
      let run: string[] = [];
      const close = () => {
        // report once per run, on the first day past the limit that this schedule owns
        if (run.length > rules.maxConsecutiveWorkDays!) {
          const day = run.slice(rules.maxConsecutiveWorkDays!).find((date) => own.has(date));
          const anyOwn = day ?? run.find((date) => own.has(date));
          if (anyOwn)
            violations.push({
              code: 'MAX_CONSECUTIVE_WORK_DAYS',
              userId,
              dateLocal: anyOwn,
              limit: rules.maxConsecutiveWorkDays!,
              actual: run.length,
            });
        }
      };
      for (const day of days) {
        if (run.length && dayNumber(day) !== dayNumber(run[run.length - 1]!) + 1) {
          close();
          run = [];
        }
        run.push(day);
      }
      close();
    }
  }
  return violations.sort(
    (left, right) =>
      left.dateLocal.localeCompare(right.dateLocal) ||
      left.userId.localeCompare(right.userId) ||
      left.code.localeCompare(right.code),
  );
}

/** The calendar range of other schedules a check must load so weekly and consecutive-day rules see their context. */
export function contextRange(periodStart: string, periodEnd: string): { from: string; to: string } {
  return {
    from: addDays(weekStart(periodStart), -SCHEDULE_MAX_DAYS),
    to: addDays(periodEnd, SCHEDULE_MAX_DAYS),
  };
}

/**
 * #1080 approved time off is a hard rule (docs/workforce-management.md §10): every own shift that covers part of
 * an approved request of the same person is reported on its date.
 */
export function timeOffViolations(
  shifts: readonly PlannedShift[],
  timeOff: readonly { userId: string; startMs: number; endMs: number }[],
): Violation[] {
  const reported = new Set<string>();
  const violations: Violation[] = [];
  for (const shift of shifts) {
    if (shift.external) continue;
    const key = `${shift.userId}|${shift.dateLocal}`;
    if (reported.has(key)) continue;
    if (
      timeOff.some(
        (span) =>
          span.userId === shift.userId && span.startMs < shift.endMs && shift.startMs < span.endMs,
      )
    ) {
      reported.add(key);
      violations.push({ code: 'ON_TIME_OFF', userId: shift.userId, dateLocal: shift.dateLocal });
    }
  }
  return violations;
}
