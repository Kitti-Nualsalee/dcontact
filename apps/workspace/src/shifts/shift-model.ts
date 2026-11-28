/**
 * #1073 pure rules of the "My shifts" tab: which week and day a shift falls on, what is happening now,
 * and when the site's clock differs from the Agent's.
 *
 * Times are shown in the Agent's own time zone (docs/workforce-management.md §11). A shift is placed on the
 * day it starts in that zone; a night shift that ends after midnight stays on the day it began.
 */
import type { MyShift } from './shift-api.js';

const DAY_MS = 24 * 60 * 60_000;

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  let found = dateFormatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatters.set(timeZone, found);
  }
  return found;
}

/** `yyyy-mm-dd` that a zone shows at an instant */
export function dateIn(timeZone: string, at: Date | string): string {
  return dateFormatter(timeZone).format(typeof at === 'string' ? new Date(at) : at);
}

const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
const dateOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** the Monday that starts the week of a calendar date */
export function mondayOf(date: string): string {
  const day = dayNumber(date);
  return dateOf(day - ((((day + 3) % 7) + 7) % 7));
}

export const addDays = (date: string, days: number) => dateOf(dayNumber(date) + days);

export type ShiftPhase = 'now' | 'next' | 'later' | 'ended';

export interface ShiftRow {
  shift: MyShift;
  /** the day the shift starts in the viewer's zone */
  date: string;
  phase: ShiftPhase;
  /** true when the site's clock reads differently from the viewer's at the start of the shift */
  siteClockDiffers: boolean;
}

export interface ShiftWeek {
  /** Monday of the week in the viewer's zone */
  monday: string;
  sunday: string;
  rows: ShiftRow[];
}

/** minutes the zone is ahead of UTC at an instant */
function offsetMinutes(timeZone: string, at: Date): number {
  const parts: Record<string, number> = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
  return Math.round((wall - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

export function siteClockDiffers(shift: MyShift, viewerZone: string): boolean {
  if (shift.timezone === viewerZone) return false;
  const start = new Date(shift.startUtc);
  try {
    return offsetMinutes(shift.timezone, start) !== offsetMinutes(viewerZone, start);
  } catch {
    // an unknown zone: say nothing rather than show a wrong time
    return false;
  }
}

/**
 * Shifts grouped by the viewer's week, in start order. The first shift that has not started yet is the
 * "next" one; a shift under way is "now" (there can be one only, shifts of an agent never overlap).
 */
export function shiftWeeks(
  items: readonly MyShift[],
  now: number,
  viewerZone: string,
): ShiftWeek[] {
  const sorted = [...items].sort(
    (left, right) => Date.parse(left.startUtc) - Date.parse(right.startUtc),
  );
  let nextFound = false;
  const weeks: ShiftWeek[] = [];
  for (const shift of sorted) {
    const start = Date.parse(shift.startUtc);
    const end = Date.parse(shift.endUtc);
    let phase: ShiftPhase;
    if (end <= now) phase = 'ended';
    else if (start <= now) phase = 'now';
    else if (!nextFound) {
      phase = 'next';
      nextFound = true;
    } else phase = 'later';
    const date = dateIn(viewerZone, shift.startUtc);
    const monday = mondayOf(date);
    let week = weeks[weeks.length - 1];
    if (!week || week.monday !== monday) {
      week = { monday, sunday: addDays(monday, 6), rows: [] };
      weeks.push(week);
    }
    week.rows.push({ shift, date, phase, siteClockDiffers: siteClockDiffers(shift, viewerZone) });
  }
  return weeks;
}

/** hours and minutes between two instants */
export function lengthOf(startUtc: string, endUtc: string): { hours: number; minutes: number } {
  const total = Math.max(0, Math.round((Date.parse(endUtc) - Date.parse(startUtc)) / 60_000));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}

const BUILT_IN = ['WORK', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'OFFLINE'] as const;
type BuiltInActivity = (typeof BUILT_IN)[number];

/** the catalog key of a built-in activity; a tenant's own activity is shown by its code */
export function activityKey(code: string): `shifts.activity.${BuiltInActivity}` | null {
  return (BUILT_IN as readonly string[]).includes(code)
    ? `shifts.activity.${code as BuiltInActivity}`
    : null;
}

/** "today", "tomorrow" or neither, for a viewer-zone date */
export function relativeDay(
  date: string,
  now: number,
  viewerZone: string,
): 'today' | 'tomorrow' | null {
  const today = dateIn(viewerZone, new Date(now));
  if (date === today) return 'today';
  if (date === addDays(today, 1)) return 'tomorrow';
  return null;
}
