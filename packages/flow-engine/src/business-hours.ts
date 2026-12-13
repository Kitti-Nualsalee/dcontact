/**
 * Business-hours evaluator for the `CONDITION` node (ADR-042 §5).
 *
 * Reads the existing `business_hours.weekly` shape: `[{ day, open, close }]` where `day` is
 * 0 = Sunday … 6 = Saturday and times are `HH:mm` in the schedule's IANA timezone.
 * A window whose close is not after its open runs past midnight into the next day.
 * `close` may be `24:00`. Holidays are whole local dates (`YYYY-MM-DD`) that count as closed.
 */

export interface WeeklyWindow {
  readonly day: number;
  readonly open: string;
  readonly close: string;
}

export interface BusinessHoursSchedule {
  readonly timezone: string;
  readonly weekly: readonly WeeklyWindow[];
  readonly holidays?: readonly string[];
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

function minutes(time: string): number {
  const [hours, mins] = time.split(':').map(Number);
  return hours! * 60 + mins!;
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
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
  return problems;
}

interface LocalTime {
  readonly date: string;
  readonly previousDate: string;
  readonly weekday: number;
  readonly minute: number;
}

function localTime(at: Date, timezone: string): LocalTime {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  const [y, m, d] = date.split('-').map(Number);
  const previous = new Date(Date.UTC(y!, m! - 1, d! - 1));
  return {
    date,
    previousDate: previous.toISOString().slice(0, 10),
    weekday: WEEKDAYS[part('weekday')] ?? 0,
    minute: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

/**
 * True when `at` falls inside an open window. A window that runs past midnight belongs to the
 * day it opens, so a holiday closes the part of that window after midnight as well.
 */
export function isWithinBusinessHours(schedule: BusinessHoursSchedule, at: Date): boolean {
  const local = localTime(at, schedule.timezone);
  const holidays = new Set(schedule.holidays ?? []);
  const yesterday = (local.weekday + 6) % 7;
  for (const window of schedule.weekly) {
    const open = minutes(window.open);
    const close = window.close === '24:00' ? MINUTES_PER_DAY : minutes(window.close);
    const overnight = close <= open;
    if (window.day === local.weekday && !holidays.has(local.date)) {
      if (local.minute >= open && (overnight || local.minute < close)) return true;
    }
    if (overnight && window.day === yesterday && !holidays.has(local.previousDate)) {
      if (local.minute < close) return true;
    }
  }
  return false;
}
