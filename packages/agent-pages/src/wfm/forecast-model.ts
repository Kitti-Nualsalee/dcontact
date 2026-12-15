/**
 * #1222 pure rules of the forecast pages: days and totals of a forecast, the staffing of a day, the numbers a
 * planner types and the bulk edit selection. No React here; the server checks every value again.
 */
import type {
  BulkSelectionInput,
  ChannelAccuracy,
  Forecast,
  ForecastChannel,
  ForecastDetail,
  ForecastInterval,
  ScheduleStaffingDay,
  StaffingRequirement,
} from './api.js';
import { WfmApiError } from './api.js';

/** below this much history the model is a rough start (plan §5.1: six weeks) */
export const MODEL_HISTORY_WEEKS = 6;
export const FORECAST_VOLUME_MAX = 10_000;
export const FORECAST_AHT_MAX = 86_400;

/** minutes from midnight as `HH:MM` */
export function minuteLabel(minute: number): string {
  const hours = Math.floor(minute / 60);
  return `${String(hours).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/** `HH:MM` as minutes from midnight; `24:00` is the end of the day; undefined when not a time */
export function minuteOf(text: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59 || hours > 24 || (hours === 24 && minutes > 0)) return undefined;
  return hours * 60 + minutes;
}

/** the days and hours of a bulk edit as the API reads them */
export function bulkSelection(
  channel: ForecastChannel,
  days: { fromDate: string; toDate: string },
  hours: { fromMinute: number; toMinute: number },
): BulkSelectionInput {
  return {
    channels: [channel],
    ...days,
    fromLocal: minuteLabel(hours.fromMinute),
    toLocal: minuteLabel(hours.toMinute),
    weekdays: [],
  };
}

/** seconds as `m:ss`, e.g. 302 → "5:02" */
export function ahtText(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** what a planner types for a handle time: `m:ss` or whole seconds; undefined when it is neither or out of range */
export function ahtOf(text: string): number | undefined {
  const trimmed = text.trim();
  const clock = /^(\d{1,4}):([0-5]\d)$/.exec(trimmed);
  const value = clock
    ? Number(clock[1]) * 60 + Number(clock[2])
    : /^\d{1,5}$/.test(trimmed)
      ? Number(trimmed)
      : undefined;
  return value !== undefined && value <= FORECAST_AHT_MAX ? value : undefined;
}

/** a volume as typed: up to two decimals, 0 – 10,000 */
export function volumeOf(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value <= FORECAST_VOLUME_MAX ? value : undefined;
}

/** the Monday after `today` (a forecast starts on a week boundary in the mockup; the server takes any day) */
export function nextMonday(today: string): string {
  const date = new Date(`${today}T00:00:00Z`);
  const ahead = (8 - date.getUTCDay()) % 7 || 7;
  date.setUTCDate(date.getUTCDate() + ahead);
  return date.toISOString().slice(0, 10);
}

/** the local dates a forecast covers, first to last */
export function forecastDates(forecast: Pick<Forecast, 'startDate' | 'endDate'>): string[] {
  const dates: string[] = [];
  const end = new Date(`${forecast.endDate}T00:00:00Z`).getTime();
  for (
    let day = new Date(`${forecast.startDate}T00:00:00Z`).getTime();
    day <= end;
    day += 86_400_000
  )
    dates.push(new Date(day).toISOString().slice(0, 10));
  return dates;
}

/** 0 = Sunday, like the server's bulk selection */
export function weekdayOf(dateLocal: string): number {
  return new Date(`${dateLocal}T00:00:00Z`).getUTCDay();
}

/** one channel's 15-minute values of one day, in wall clock order */
export function dayIntervals(
  intervals: readonly ForecastInterval[],
  channel: ForecastChannel,
  dateLocal: string,
): ForecastInterval[] {
  return intervals
    .filter((slot) => slot.channel === channel && slot.dateLocal === dateLocal)
    .sort((a, b) => a.intervalStart.localeCompare(b.intervalStart));
}

export interface VolumeTotal {
  volume: number;
  /** handle time weighted by volume; 0 without volume */
  ahtSec: number;
  manual: number;
  imported: number;
  intervals: number;
}

function addTo(total: VolumeTotal, slot: ForecastInterval) {
  total.ahtSec =
    total.volume + slot.volume > 0
      ? (total.ahtSec * total.volume + slot.ahtSec * slot.volume) / (total.volume + slot.volume)
      : 0;
  total.volume += slot.volume;
  total.intervals += 1;
  if (slot.source === 'MANUAL') total.manual += 1;
  if (slot.source === 'IMPORT') total.imported += 1;
}

const emptyTotal = (): VolumeTotal => ({
  volume: 0,
  ahtSec: 0,
  manual: 0,
  imported: 0,
  intervals: 0,
});

/** totals of the selected intervals; `channel` undefined = every channel */
export function volumeTotal(
  intervals: readonly ForecastInterval[],
  filter: { channel?: ForecastChannel; dateLocal?: string } = {},
): VolumeTotal {
  const total = emptyTotal();
  for (const slot of intervals)
    if (
      (!filter.channel || slot.channel === filter.channel) &&
      (!filter.dateLocal || slot.dateLocal === filter.dateLocal)
    )
      addTo(total, slot);
  return total;
}

export interface StaffingPoint {
  intervalStart: string;
  minuteLocal: number;
  onFloor: number;
  scheduled: number;
  volume: number;
}

/** people per 15 minutes of one day, every channel added up */
export function dayStaffing(detail: ForecastDetail, dateLocal: string): StaffingPoint[] {
  const where = new Map<string, { minuteLocal: number; volume: number }>();
  for (const slot of detail.intervals) {
    if (slot.dateLocal !== dateLocal) continue;
    const current = where.get(slot.intervalStart);
    where.set(slot.intervalStart, {
      minuteLocal: slot.minuteLocal,
      volume: (current?.volume ?? 0) + slot.volume,
    });
  }
  const points = new Map<string, StaffingPoint>();
  for (const row of detail.requirements) {
    const place = where.get(row.intervalStart);
    if (!place) continue;
    const point = points.get(row.intervalStart) ?? {
      intervalStart: row.intervalStart,
      minuteLocal: place.minuteLocal,
      onFloor: 0,
      scheduled: 0,
      volume: place.volume,
    };
    point.onFloor += row.onFloor;
    point.scheduled += row.scheduled;
    points.set(row.intervalStart, point);
  }
  return [...points.values()].sort((a, b) => a.intervalStart.localeCompare(b.intervalStart));
}

export interface StaffingSummary {
  volume: number;
  peakOnFloor: number;
  peakOnFloorAt: number | null;
  peakScheduled: number;
  /** scheduled person-hours: each person in a 15-minute interval is a quarter hour */
  personHours: number;
}

export function staffingSummary(points: readonly StaffingPoint[]): StaffingSummary {
  let peakOnFloor = 0;
  let peakOnFloorAt: number | null = null;
  let peakScheduled = 0;
  let quarters = 0;
  let volume = 0;
  for (const point of points) {
    if (point.onFloor > peakOnFloor) {
      peakOnFloor = point.onFloor;
      peakOnFloorAt = point.minuteLocal;
    }
    peakScheduled = Math.max(peakScheduled, point.scheduled);
    quarters += point.scheduled;
    volume += point.volume;
  }
  return { volume, peakOnFloor, peakOnFloorAt, peakScheduled, personHours: quarters / 4 };
}

/** the share of the voice work the forecast expects within the threshold over a day, null without voice */
export function daySl(
  requirements: readonly StaffingRequirement[],
  intervals: readonly ForecastInterval[],
  dateLocal: string,
): number | null {
  const volume = new Map(
    intervals
      .filter((slot) => slot.channel === 'VOICE' && slot.dateLocal === dateLocal)
      .map((slot) => [slot.intervalStart, slot.volume]),
  );
  let offered = 0;
  let within = 0;
  for (const row of requirements) {
    if (row.channel !== 'VOICE' || row.expectedSlPct === null) continue;
    const calls = volume.get(row.intervalStart);
    if (!calls) continue;
    offered += calls;
    within += (calls * row.expectedSlPct) / 100;
  }
  return offered > 0 ? Math.round((within / offered) * 1000) / 10 : null;
}

/** the badge tone of a forecast status (tones of `Badge`); the badge always carries the word too */
export function forecastTone(
  status: Forecast['status'],
): 'success' | 'info' | 'neutral' | 'critical' | 'accent' {
  switch (status) {
    case 'READY':
      return 'success';
    case 'IN_USE':
      return 'accent';
    case 'RUNNING':
      return 'info';
    case 'FAILED':
      return 'critical';
    default:
      return 'neutral';
  }
}

/** a forecast can still be edited until it is archived; IN_USE edits flow into the schedules that use it */
export const forecastEditable = (status: Forecast['status']) =>
  status === 'READY' || status === 'IN_USE' || status === 'DRAFT';

/** the schedule row that reads "short in N of M intervals"; null days read as "no forecast" */
export function coverageTone(day: ScheduleStaffingDay): 'none' | 'ok' | 'short' | 'critical' {
  if (day.coveragePct === null) return 'none';
  if (day.shortIntervals === 0) return 'ok';
  return day.shortIntervals * 10 > day.requiredIntervals ? 'critical' : 'short';
}

/** staffing rows stay away when forecasts are off (404) or the caller may not read them (403); other failures show */
export function staffingHidden(error: unknown): boolean {
  return error instanceof WfmApiError && (error.status === 403 || error.status === 404);
}

// ───── forecast against actual ─────

/**
 * Forecasts a report can be about, newest first: those whose first day has passed, with
 * `today` read in the time zone of the forecast's site. The one in use comes first,
 * as it is the one the schedules were made from.
 */
export function reportForecasts(
  forecasts: readonly Forecast[],
  today: (forecast: Forecast) => string,
): Forecast[] {
  return forecasts
    .filter((forecast) => forecast.startDate < today(forecast))
    .sort(
      (a, b) =>
        Number(b.status === 'IN_USE') - Number(a.status === 'IN_USE') ||
        b.startDate.localeCompare(a.startDate) ||
        a.name.localeCompare(b.name),
    );
}

/** how far the actual volume was from the forecast, in percent of the forecast; null without a forecast */
export function differencePct(figures: { actual: number; forecast: number }): number | null {
  return figures.forecast > 0
    ? ((figures.actual - figures.forecast) / figures.forecast) * 100
    : null;
}

/** the measured day with the most contacts between forecast and actual; undefined when every day was right */
export function furthestDay(report: ChannelAccuracy): ChannelAccuracy['days'][number] | undefined {
  const off = (day: { actual: number; forecast: number }) => Math.abs(day.actual - day.forecast);
  return report.days
    .filter((day) => day.measured && off(day) >= 0.5)
    .reduce<ChannelAccuracy['days'][number] | undefined>(
      (worst, day) => (!worst || off(day) > off(worst) ? day : worst),
      undefined,
    );
}

/** fewer measured days than this say nothing about a habit */
export const REGULAR_MISS_DAYS = 3;
const REGULAR_MISS_SHARE = 0.75;

export interface RegularMiss {
  hour: number;
  direction: 'over' | 'under';
  days: number;
}

/** the hour that missed the same way on at least three quarters of the measured days, the largest miss first */
export function regularMiss(report: ChannelAccuracy): RegularMiss | undefined {
  const { measuredDays } = report.total;
  if (measuredDays < REGULAR_MISS_DAYS) return undefined;
  let found: (RegularMiss & { size: number }) | undefined;
  for (const { hour, actual, forecast, daysOver, daysUnder } of report.hours) {
    const direction = daysOver >= daysUnder ? 'over' : 'under';
    const days = Math.max(daysOver, daysUnder);
    const size = direction === 'over' ? actual - forecast : forecast - actual;
    if (days < measuredDays * REGULAR_MISS_SHARE || size <= (found?.size ?? 0)) continue;
    found = { hour, direction, days, size };
  }
  return found && { hour: found.hour, direction: found.direction, days: found.days };
}
