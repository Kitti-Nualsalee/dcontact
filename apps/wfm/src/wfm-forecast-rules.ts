/**
 * #1222 — the arithmetic of W4 (plan §8, docs/workforce-management.md §5–§6), without a database:
 * Erlang C for immediate work, Erlang C on chat slots for concurrent work, the backlog formula for deferrable
 * work, shrinkage, the weighted same-weekday forecast and WAPE. Every function is pure so it can be tested on
 * numbers worked out by hand.
 */
import { addDays, dayNumber, isLocalDate, localMinutesAt, wallClockToUtc } from './wfm-time.js';

export const WFM_CHANNELS = ['VOICE', 'WEBCHAT', 'LINE', 'FACEBOOK', 'WHATSAPP', 'EMAIL'] as const;
export type WfmChannel = (typeof WFM_CHANNELS)[number];

/** The class of a channel picks the staffing formula (ADR-008 item 7); the channel name never does */
export type ChannelClass = 'IMMEDIATE' | 'CONCURRENT' | 'DEFERRABLE';

export const CHANNEL_CLASS: Record<WfmChannel, ChannelClass> = {
  VOICE: 'IMMEDIATE',
  WEBCHAT: 'CONCURRENT',
  LINE: 'CONCURRENT',
  FACEBOOK: 'CONCURRENT',
  WHATSAPP: 'CONCURRENT',
  EMAIL: 'DEFERRABLE',
};

export function isWfmChannel(value: unknown): value is WfmChannel {
  return typeof value === 'string' && (WFM_CHANNELS as readonly string[]).includes(value);
}

export const INTERVAL_SEC = 900;
export const INTERVAL_MS = INTERVAL_SEC * 1000;
/** no interval needs more people than this; the search stops here instead of looping on bad input */
export const STAFF_MAX = 5000;
/** the column limits of an interval: volume per 15 minutes and handle time */
export const FORECAST_VOLUME_LIMIT = 10_000;
export const AHT_LIMIT_SEC = 86_400;

// ───────────────────────────── Erlang C ─────────────────────────────

/** Erlang B by the recursion B(n) = A·B(n−1) / (n + A·B(n−1)), which never overflows like the factorial form */
export function erlangB(agents: number, erlangs: number): number {
  let b = 1;
  for (let n = 1; n <= agents; n += 1) b = (erlangs * b) / (n + erlangs * b);
  return b;
}

/** Probability that a contact waits; 1 when the agents cannot keep up (N ≤ A) */
export function erlangC(agents: number, erlangs: number): number {
  if (erlangs <= 0) return 0;
  if (agents <= erlangs) return 1;
  const b = erlangB(agents, erlangs);
  return b / (1 - (erlangs / agents) * (1 - b));
}

export interface QueueOutcome {
  /** 0–1 */
  serviceLevel: number;
  asaSec: number;
  /** 0–1 */
  occupancy: number;
}

/** What N agents deliver for A erlangs: SL = 1 − C·e^(−(N−A)·T/AHT), ASA = C·AHT/(N−A), occupancy = A/N */
export function queueOutcome(
  agents: number,
  erlangs: number,
  ahtSec: number,
  thresholdSec: number,
): QueueOutcome {
  if (erlangs <= 0) return { serviceLevel: 1, asaSec: 0, occupancy: 0 };
  if (agents <= erlangs) return { serviceLevel: 0, asaSec: Number.POSITIVE_INFINITY, occupancy: 1 };
  const c = erlangC(agents, erlangs);
  return {
    serviceLevel: Math.max(0, 1 - c * Math.exp((-(agents - erlangs) * thresholdSec) / ahtSec)),
    asaSec: (c * ahtSec) / (agents - erlangs),
    occupancy: erlangs / agents,
  };
}

export interface StaffingTargets {
  /** 1–100 */
  slTargetPct: number;
  slThresholdSec: number;
  /** 50–100 */
  maxOccupancyPct: number;
  /** 0–90 */
  shrinkagePct: number;
  chatConcurrency: number;
  /** α of §6.2 in percent: each extra chat at the same time makes every chat this much slower */
  chatSlowdownPct: number;
  deferrableSlaHours: number;
}

export interface IntervalDemand {
  /** contacts offered in the 15 minutes */
  volume: number;
  ahtSec: number;
}

export interface IntervalStaffing {
  workloadErlangs: number;
  onFloor: number;
  scheduled: number;
  /** percent, null when there is no work to measure against */
  expectedSlPct: number | null;
  expectedAsaSec: number | null;
  occupancyPct: number | null;
}

const EPSILON = 1e-9;

/** People to schedule for people on the floor: ÷ (1 − shrinkage), 10 at 20% = 13 */
export function scheduledFor(onFloor: number, shrinkagePct: number): number {
  if (onFloor <= 0) return 0;
  return Math.ceil(onFloor / (1 - shrinkagePct / 100) - EPSILON);
}

/** The fewest servers N > A that reach the service level and stay under the occupancy ceiling */
export function serversFor(erlangs: number, ahtSec: number, targets: StaffingTargets): number {
  if (erlangs <= 0 || ahtSec <= 0) return 0;
  const target = targets.slTargetPct / 100;
  const ceiling = targets.maxOccupancyPct / 100;
  if (erlangs >= STAFF_MAX) return STAFF_MAX;
  // occupancy ≤ ceiling gives a floor without searching
  const start = Math.max(Math.floor(erlangs) + 1, Math.ceil(erlangs / ceiling - EPSILON));
  // Erlang B carried forward from n − 1: one step per candidate, so the search is O(N), never O(N²)
  let b = 1;
  for (let n = 1; n <= STAFF_MAX; n += 1) {
    b = (erlangs * b) / (n + erlangs * b);
    if (n < start) continue;
    const c = b / (1 - (erlangs / n) * (1 - b));
    const sl = 1 - c * Math.exp((-(n - erlangs) * targets.slThresholdSec) / ahtSec);
    if (sl >= target - EPSILON) return n;
  }
  return STAFF_MAX;
}

function percent(value: number): number {
  return Math.round(value * 10_000) / 100;
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/** Immediate work (voice): Erlang C on the 15 minutes */
export function immediateStaffing(
  demand: IntervalDemand,
  targets: StaffingTargets,
): IntervalStaffing {
  const erlangs = (demand.volume * demand.ahtSec) / INTERVAL_SEC;
  const onFloor = serversFor(erlangs, demand.ahtSec, targets);
  return outcomeRow(erlangs, onFloor, onFloor, demand.ahtSec, targets);
}

/**
 * Concurrent work (chat): one agent holds `c` chats, each slower by α per extra chat, so the queue is solved on
 * chat slots with the stretched AHT and the slots are divided among agents (§6.2)
 */
export function concurrentStaffing(
  demand: IntervalDemand,
  targets: StaffingTargets,
): IntervalStaffing {
  const c = Math.max(1, targets.chatConcurrency);
  const aht = demand.ahtSec * (1 + (targets.chatSlowdownPct / 100) * (c - 1));
  const erlangs = (demand.volume * aht) / INTERVAL_SEC;
  const slots = serversFor(erlangs, aht, targets);
  const onFloor = Math.ceil(slots / c);
  return outcomeRow(erlangs, onFloor, slots, aht, targets);
}

function outcomeRow(
  erlangs: number,
  onFloor: number,
  servers: number,
  ahtSec: number,
  targets: StaffingTargets,
): IntervalStaffing {
  if (onFloor === 0) {
    return {
      workloadErlangs: round(erlangs, 3),
      onFloor: 0,
      scheduled: 0,
      expectedSlPct: null,
      expectedAsaSec: null,
      occupancyPct: null,
    };
  }
  const outcome = queueOutcome(servers, erlangs, ahtSec, targets.slThresholdSec);
  return {
    workloadErlangs: round(erlangs, 3),
    onFloor,
    scheduled: scheduledFor(onFloor, targets.shrinkagePct),
    expectedSlPct: percent(outcome.serviceLevel),
    expectedAsaSec: Number.isFinite(outcome.asaSec) ? round(outcome.asaSec, 2) : null,
    occupancyPct: percent(Math.min(1, outcome.occupancy)),
  };
}

/**
 * Deferrable work (email): not a queue. The work that arrives in the SLA window from this interval on has to be
 * done inside that window, so the floor carries its average load at the occupancy ceiling (§6.3; there is no
 * backlog at planning time). Erlang C here would ask for several times too many people.
 */
export function deferrableStaffing(
  demands: readonly IntervalDemand[],
  targets: StaffingTargets,
): IntervalStaffing[] {
  const window = Math.max(1, Math.round((targets.deferrableSlaHours * 3600) / INTERVAL_SEC));
  const ceiling = targets.maxOccupancyPct / 100;
  const load = demands.map((demand) => (demand.volume * demand.ahtSec) / INTERVAL_SEC);
  const rows: IntervalStaffing[] = [];
  let sum = 0;
  // sliding sum over [i, i + window)
  for (let i = 0; i < Math.min(window, load.length); i += 1) sum += load[i]!;
  for (let i = 0; i < load.length; i += 1) {
    const erlangs = load[i]!;
    // near the end of the horizon the window is shorter: average over what is left, not over the full window
    const average = sum / Math.min(window, load.length - i);
    const onFloor =
      average <= EPSILON ? 0 : Math.min(STAFF_MAX, Math.ceil(average / ceiling - EPSILON));
    rows.push({
      workloadErlangs: round(erlangs, 3),
      onFloor,
      scheduled: scheduledFor(onFloor, targets.shrinkagePct),
      expectedSlPct: null,
      expectedAsaSec: null,
      occupancyPct: onFloor ? percent(Math.min(1, average / onFloor)) : null,
    });
    sum -= erlangs;
    if (i + window < load.length) sum += load[i + window]!;
  }
  return rows;
}

/** Staffing for one channel's intervals in time order */
export function staffChannel(
  channel: WfmChannel,
  demands: readonly IntervalDemand[],
  targets: StaffingTargets,
): IntervalStaffing[] {
  switch (CHANNEL_CLASS[channel]) {
    case 'IMMEDIATE':
      return demands.map((demand) => immediateStaffing(demand, targets));
    case 'CONCURRENT':
      return demands.map((demand) => concurrentStaffing(demand, targets));
    case 'DEFERRABLE':
      return deferrableStaffing(demands, targets);
  }
}

// ───────────────────────────── the forecast model ─────────────────────────────

/** One measured interval of history, already placed on the group's wall clock */
export interface HistoryInterval {
  channel: WfmChannel;
  dateLocal: string;
  /** minutes from local midnight, a multiple of 15 */
  minuteLocal: number;
  offered: number;
  handled: number;
  ahtSec: number;
}

export interface SpecialDayFactor {
  dateLocal: string;
  volumeFactor: number;
  ahtFactor: number;
  excludeFromHistory: boolean;
}

export interface ForecastSlot {
  channel: WfmChannel;
  intervalStart: Date;
  dateLocal: string;
  volume: number;
  ahtSec: number;
}

export interface ForecastModelInput {
  timeZone: string;
  startDate: string;
  weeks: number;
  channels: readonly WfmChannel[];
  historyWeeks: number;
  /** the last local date whose history may be used (yesterday when the run happens before the start) */
  historyEndDate: string;
  history: readonly HistoryInterval[];
  specialDays: readonly SpecialDayFactor[];
}

export interface ForecastModelResult {
  slots: ForecastSlot[];
  /** days of history behind the channel with the least: 0 = a channel has none, fill it in or import */
  historyDays: number;
  /** weeks of history behind those days, see `weeksOfHistory` */
  historyWeeksUsed: number;
}

/** The 15-minute intervals of a local date, as UTC instants (92 or 100 on the days the clocks change) */
export function intervalsOfDay(timeZone: string, dateLocal: string): Date[] {
  const from = wallClockToUtc(timeZone, dateLocal, 0).getTime();
  const to = wallClockToUtc(timeZone, addDays(dateLocal, 1), 0).getTime();
  const out: Date[] = [];
  for (let t = from; t < to; t += INTERVAL_MS) out.push(new Date(t));
  return out;
}

const weekday = (dateLocal: string) => (((dayNumber(dateLocal) + 4) % 7) + 7) % 7;

/** a weekday whose average day has less than this share of the busiest weekday's work is not a working day */
const WORKING_DAY_SHARE = 0.1;

/**
 * Weeks of history behind the work offered per date: how many times the typical working weekday occurs (the lower
 * median). The model averages same weekdays, so this is how many samples it has; a centre closed at weekends is not
 * short of history, and neither a one-off Saturday, a few stray calls on Sundays nor a holiday moves the figure. A
 * working weekday that repeats but has at most half of that was opened later: its own samples decide, because its
 * forecast rests on them alone.
 */
export function weeksOfHistory(offeredByDate: ReadonlyMap<string, number>): number {
  const perWeekday = new Map<number, { days: number; offered: number }>();
  for (const [date, offered] of offeredByDate) {
    const entry = perWeekday.get(weekday(date)) ?? { days: 0, offered: 0 };
    perWeekday.set(weekday(date), { days: entry.days + 1, offered: entry.offered + offered });
  }
  const all = [...perWeekday.values()];
  const busiest = Math.max(0, ...all.map((entry) => entry.offered / entry.days));
  const counts = all
    .filter((entry) => entry.offered / entry.days >= busiest * WORKING_DAY_SHARE)
    .map((entry) => entry.days)
    .sort((x, y) => x - y);
  const typical = counts[Math.floor((counts.length - 1) / 2)] ?? 0;
  return counts.find((count) => count >= 2 && count <= typical / 2) ?? typical;
}

/**
 * The weighted same-weekday model (plan §8): every forecast interval is the average of the same weekday and the
 * same wall-clock interval over the last `historyWeeks` weeks, the most recent week weighing most (weights n…1).
 * Days flagged as special are left out of the base and their own forecast is scaled by the day's factors.
 * A day with no measured interval at all is missing, not zero; inside a day that has data a missing interval
 * counts as zero work. AHT is averaged separately, weighted by the contacts handled.
 */
export function forecastModel(input: ForecastModelInput): ForecastModelResult {
  const excluded = new Set(
    input.specialDays.filter((day) => day.excludeFromHistory).map((day) => day.dateLocal),
  );
  const factors = new Map(input.specialDays.map((day) => [day.dateLocal, day]));
  const historyStart = addDays(input.historyEndDate, -(input.historyWeeks * 7 - 1));

  // channel → date → minute → interval
  const byDay = new Map<string, Map<string, Map<number, HistoryInterval>>>();
  // per channel: a channel opened two weeks ago is averaged over its own two weeks, not over the group's eight
  const daysWithData = new Map<string, Set<string>>();
  for (const row of input.history) {
    if (
      row.dateLocal < historyStart ||
      row.dateLocal > input.historyEndDate ||
      excluded.has(row.dateLocal)
    )
      continue;
    let days = daysWithData.get(row.channel);
    if (!days) daysWithData.set(row.channel, (days = new Set()));
    days.add(row.dateLocal);
    let channel = byDay.get(row.channel);
    if (!channel) byDay.set(row.channel, (channel = new Map()));
    let day = channel.get(row.dateLocal);
    if (!day) channel.set(row.dateLocal, (day = new Map()));
    day.set(row.minuteLocal, row);
  }

  // base days per channel and weekday, newest first, with their weights
  const baseDays = new Map<string, Map<number, { date: string; weight: number }[]>>();
  for (const channel of input.channels) {
    const perWeekday = new Map<number, { date: string; weight: number }[]>();
    for (let w = 0; w < 7; w += 1) perWeekday.set(w, []);
    for (const date of [...(daysWithData.get(channel) ?? [])].sort().reverse())
      perWeekday.get(weekday(date))!.push({ date, weight: 0 });
    for (const list of perWeekday.values())
      list.forEach((entry, index) => (entry.weight = list.length - index));
    baseDays.set(channel, perWeekday);
  }

  const slots: ForecastSlot[] = [];
  const days = input.weeks * 7;
  for (let d = 0; d < days; d += 1) {
    const dateLocal = addDays(input.startDate, d);
    const factor = factors.get(dateLocal);
    const instants = intervalsOfDay(input.timeZone, dateLocal);
    for (const channel of input.channels) {
      const base = baseDays.get(channel)!.get(weekday(dateLocal))!;
      const history = byDay.get(channel);
      const ahtFallback = dayAht(base, history);
      for (const intervalStart of instants) {
        const minute = localMinutesAt(input.timeZone, intervalStart);
        let weights = 0;
        let volume = 0;
        let handled = 0;
        let ahtSum = 0;
        for (const { date, weight } of base) {
          weights += weight;
          const row = history?.get(date)?.get(minute);
          if (!row) continue;
          volume += weight * row.offered;
          handled += weight * row.handled;
          ahtSum += weight * row.handled * row.ahtSec;
        }
        const baseVolume = weights ? volume / weights : 0;
        const baseAht = handled ? ahtSum / handled : ahtFallback;
        slots.push({
          channel,
          intervalStart,
          dateLocal,
          volume: Math.min(
            FORECAST_VOLUME_LIMIT,
            round(baseVolume * (factor?.volumeFactor ?? 1), 2),
          ),
          ahtSec: Math.min(AHT_LIMIT_SEC, Math.round(baseAht * (factor?.ahtFactor ?? 1))),
        });
      }
    }
  }
  // the weakest channel decides: a forecast with one channel lacking history must say so
  const historyDays = Math.min(
    ...input.channels.map((channel) => daysWithData.get(channel)?.size ?? 0),
  );
  const historyWeeksUsed = Math.min(
    ...input.channels.map((channel) =>
      weeksOfHistory(
        new Map(
          [...(byDay.get(channel) ?? [])].map(([date, rows]) => [
            date,
            [...rows.values()].reduce((sum, row) => sum + row.offered, 0),
          ]),
        ),
      ),
    ),
  );
  return { slots, historyDays, historyWeeksUsed };
}

/** AHT of the base days as a whole, for an interval that handled nothing in the base */
function dayAht(
  base: readonly { date: string; weight: number }[],
  history: Map<string, Map<number, HistoryInterval>> | undefined,
): number {
  let handled = 0;
  let sum = 0;
  for (const { date, weight } of base) {
    for (const row of history?.get(date)?.values() ?? []) {
      handled += weight * row.handled;
      sum += weight * row.handled * row.ahtSec;
    }
  }
  return handled ? sum / handled : 0;
}

// ───────────────────────────── accuracy ─────────────────────────────

/** WAPE = Σ|actual − forecast| ÷ Σ actual; null when nothing actually arrived (MAPE would divide by zero) */
export function wape(pairs: readonly { actual: number; forecast: number }[]): number | null {
  let error = 0;
  let total = 0;
  for (const { actual, forecast } of pairs) {
    error += Math.abs(actual - forecast);
    total += actual;
  }
  return total > 0 ? round((error / total) * 100, 2) : null;
}

export interface AccuracySlot {
  dateLocal: string;
  minuteLocal: number;
  /** what the forecast said */
  volume: number;
  ahtSec: number;
  /** what was measured; undefined = nothing recorded in the interval */
  actual?: { offered: number; handled: number; ahtSec: number };
}

/** Forecast against actual over some days; AHT is null when nothing was handled or expected */
export interface AccuracyFigures {
  actual: number;
  forecast: number;
  wapePct: number | null;
  actualAhtSec: number | null;
  forecastAhtSec: number | null;
}

export interface ChannelAccuracy {
  /** every day that has passed; a day without one measured interval is missing, not zero, and is in no total */
  days: (AccuracyFigures & { dateLocal: string; measured: boolean })[];
  /** the forecast's own weeks, over their measured days */
  weeks: (AccuracyFigures & { startDate: string; measuredDays: number })[];
  /** per hour of the day: on how many measured days more or less arrived than forecast */
  hours: { hour: number; actual: number; forecast: number; daysOver: number; daysUnder: number }[];
  total: AccuracyFigures & { measuredDays: number; missingDays: number };
}

function accuracyFigures(slots: readonly AccuracySlot[]): AccuracyFigures {
  let actual = 0;
  let forecast = 0;
  let handled = 0;
  let handledSec = 0;
  let forecastSec = 0;
  for (const slot of slots) {
    forecast += slot.volume;
    forecastSec += slot.volume * slot.ahtSec;
    if (!slot.actual) continue;
    actual += slot.actual.offered;
    handled += slot.actual.handled;
    handledSec += slot.actual.handled * slot.actual.ahtSec;
  }
  return {
    actual,
    forecast: round(forecast, 2),
    wapePct: wape(
      slots.map((slot) => ({ actual: slot.actual?.offered ?? 0, forecast: slot.volume })),
    ),
    actualAhtSec: handled ? Math.round(handledSec / handled) : null,
    forecastAhtSec: forecast > 0 ? Math.round(forecastSec / forecast) : null,
  };
}

/** How one channel of a forecast that starts on `startDate` did; `slots` are its intervals of the days passed */
export function channelAccuracy(
  startDate: string,
  slots: readonly AccuracySlot[],
): ChannelAccuracy {
  const byDate = new Map<string, AccuracySlot[]>();
  for (const slot of slots) {
    const list = byDate.get(slot.dateLocal);
    if (list) list.push(slot);
    else byDate.set(slot.dateLocal, [slot]);
  }
  const dates = [...byDate.keys()].sort();
  const measured = dates.filter((date) => byDate.get(date)!.some((slot) => slot.actual));
  const isMeasured = new Set(measured);
  const of = (list: readonly string[]) => list.flatMap((date) => byDate.get(date)!);

  const weekOf = (date: string) => Math.floor((dayNumber(date) - dayNumber(startDate)) / 7);
  const weeks = [...new Set(dates.map(weekOf))].map((week) => {
    const inWeek = measured.filter((date) => weekOf(date) === week);
    return {
      startDate: addDays(startDate, week * 7),
      measuredDays: inWeek.length,
      ...accuracyFigures(of(inWeek)),
    };
  });

  const hours = Array.from({ length: 24 }, (_, hour) => {
    const entry = { hour, actual: 0, forecast: 0, daysOver: 0, daysUnder: 0 };
    for (const date of measured) {
      let actual = 0;
      let forecast = 0;
      for (const slot of byDate.get(date)!) {
        if (Math.floor(slot.minuteLocal / 60) !== hour) continue;
        actual += slot.actual?.offered ?? 0;
        forecast += slot.volume;
      }
      entry.actual += actual;
      entry.forecast += forecast;
      // calls come whole: less than half of one apart is as close as a forecast can be
      if (actual - forecast >= 0.5) entry.daysOver += 1;
      else if (forecast - actual >= 0.5) entry.daysUnder += 1;
    }
    return { ...entry, forecast: round(entry.forecast, 2) };
  });

  return {
    days: dates.map((dateLocal) => ({
      dateLocal,
      measured: isMeasured.has(dateLocal),
      ...accuracyFigures(byDate.get(dateLocal)!),
    })),
    weeks,
    hours,
    total: {
      ...accuracyFigures(of(measured)),
      measuredDays: measured.length,
      // a closed day, with nothing forecast and nothing recorded, is not missing
      missingDays: dates.filter(
        (date) => !isMeasured.has(date) && byDate.get(date)!.some((slot) => slot.volume > 0),
      ).length,
    },
  };
}

// ───────────────────────────── history files ─────────────────────────────

export interface ParsedHistoryRow {
  line: number;
  channel: WfmChannel;
  intervalStart: Date;
  offered: number;
  handled: number;
  abandoned: number;
  answeredInSl: number;
  ahtSec: number;
  acwSec: number;
}

export interface HistoryRowError {
  line: number;
  field: string;
  code: 'REQUIRED' | 'INVALID' | 'NOT_ON_INTERVAL' | 'COUNTS' | 'DUPLICATE' | 'IN_FUTURE';
}

export interface ParsedHistory {
  rows: ParsedHistoryRow[];
  errors: HistoryRowError[];
  rowCount: number;
}

export const HISTORY_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const HISTORY_IMPORT_MAX_ROWS = 40_000;
const HISTORY_REQUIRED = [
  'interval_start',
  'channel',
  'offered',
  'handled',
  'abandoned',
  'aht_sec',
] as const;
const HISTORY_OPTIONAL = ['answered_in_sl', 'acw_sec'] as const;
const LOCAL_STAMP = /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)(?::00)?$/;
const ZONED_STAMP =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export class HistoryFileError extends Error {
  constructor(readonly field: string) {
    super(`history file: ${field}`);
    this.name = 'HistoryFileError';
  }
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      out.push(field);
      field = '';
    } else field += ch;
  }
  out.push(field);
  return out.map((value) => value.trim());
}

function count(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  if (!/^\d{1,9}$/.test(value)) return Number.NaN;
  return Number(value);
}

/**
 * A history file: a header line with interval_start, channel, offered, handled, abandoned, aht_sec and optionally
 * answered_in_sl, acw_sec. `interval_start` is either an instant with its offset (2026-11-02T08:15:00+07:00) or a
 * wall-clock reading of the group's site (2026-11-02 08:15). Bad rows are reported by line, field and code, never
 * with their content, and do not stop the good ones.
 */
export function parseHistoryCsv(text: string, timeZone: string, now: Date): ParsedHistory {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? '').map((name) => name.toLowerCase());
  for (const required of HISTORY_REQUIRED)
    if (!header.includes(required)) throw new HistoryFileError(required);
  const known = new Set<string>([...HISTORY_REQUIRED, ...HISTORY_OPTIONAL]);
  // an unknown column is reported as `header`: the client's text is not echoed back
  for (const name of header) if (!known.has(name)) throw new HistoryFileError('header');
  if (new Set(header).size !== header.length) throw new HistoryFileError('header');
  const at = (cells: string[], name: string) => {
    const index = header.indexOf(name);
    return index < 0 ? undefined : cells[index];
  };

  const rows: ParsedHistoryRow[] = [];
  const errors: HistoryRowError[] = [];
  const seen = new Set<string>();
  let rowCount = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (!raw.trim()) continue;
    rowCount += 1;
    if (rowCount > HISTORY_IMPORT_MAX_ROWS) throw new HistoryFileError('rows');
    const line = i + 1;
    const cells = splitCsvLine(raw);
    const fail = (field: string, code: HistoryRowError['code']) =>
      errors.push({ line, field, code });

    const stamp = at(cells, 'interval_start') ?? '';
    let instant: Date | null = null;
    // the date part must exist: Date and wallClockToUtc both roll 31 February over into March
    const local = LOCAL_STAMP.exec(stamp);
    const zoned = local ? null : ZONED_STAMP.exec(stamp);
    if (local && isLocalDate(local[1]))
      instant = wallClockToUtc(timeZone, local[1]!, Number(local[2]) * 60 + Number(local[3]));
    else if (zoned && isLocalDate(zoned[1])) instant = new Date(stamp);
    if (!stamp) {
      fail('interval_start', 'REQUIRED');
      continue;
    }
    if (!instant || Number.isNaN(instant.getTime())) {
      fail('interval_start', 'INVALID');
      continue;
    }
    if (instant.getTime() % INTERVAL_MS !== 0) {
      fail('interval_start', 'NOT_ON_INTERVAL');
      continue;
    }
    if (instant.getTime() >= now.getTime()) {
      fail('interval_start', 'IN_FUTURE');
      continue;
    }
    const channel = (at(cells, 'channel') ?? '').toUpperCase();
    if (!isWfmChannel(channel)) {
      fail('channel', channel ? 'INVALID' : 'REQUIRED');
      continue;
    }
    const values: Record<string, number> = {};
    let bad = false;
    for (const name of [...HISTORY_REQUIRED.slice(2), ...HISTORY_OPTIONAL]) {
      const parsed = count(at(cells, name));
      const optional = (HISTORY_OPTIONAL as readonly string[]).includes(name);
      if (parsed === null && optional) values[name] = 0;
      else if (parsed === null) {
        fail(name, 'REQUIRED');
        bad = true;
        break;
      } else if (
        Number.isNaN(parsed) ||
        ((name === 'aht_sec' || name === 'acw_sec') && parsed > AHT_LIMIT_SEC) ||
        parsed > FORECAST_VOLUME_LIMIT
      ) {
        fail(name, 'INVALID');
        bad = true;
        break;
      } else values[name] = parsed;
    }
    if (bad) continue;
    if (
      values.handled! + values.abandoned! > values.offered! ||
      values.answered_in_sl! > values.handled!
    ) {
      fail('offered', 'COUNTS');
      continue;
    }
    const key = `${channel}|${instant.getTime()}`;
    if (seen.has(key)) {
      fail('interval_start', 'DUPLICATE');
      continue;
    }
    seen.add(key);
    rows.push({
      line,
      channel,
      intervalStart: instant,
      offered: values.offered!,
      handled: values.handled!,
      abandoned: values.abandoned!,
      answeredInSl: values.answered_in_sl!,
      ahtSec: values.aht_sec!,
      acwSec: values.acw_sec!,
    });
  }
  return { rows, errors, rowCount };
}

// ───────────────────────────── bulk edits ─────────────────────────────

export type BulkEditKind = 'SCALE' | 'SET' | 'RESET';

export interface BulkSelection {
  channels: readonly WfmChannel[];
  fromDate: string;
  toDate: string;
  /** wall clock, inclusive start */
  fromMinute: number;
  /** wall clock, exclusive end (1440 = end of day) */
  toMinute: number;
  /** 0 = Sunday; empty = every weekday */
  weekdays: readonly number[];
}

/** Whether an interval falls in a bulk edit's selection */
export function selects(
  selection: BulkSelection,
  slot: { channel: WfmChannel; dateLocal: string; minuteLocal: number },
): boolean {
  return (
    selection.channels.includes(slot.channel) &&
    slot.dateLocal >= selection.fromDate &&
    slot.dateLocal <= selection.toDate &&
    slot.minuteLocal >= selection.fromMinute &&
    slot.minuteLocal < selection.toMinute &&
    (selection.weekdays.length === 0 || selection.weekdays.includes(weekday(slot.dateLocal)))
  );
}

export { weekday as weekdayOf };

// ───────────────────────────── schedule coverage ─────────────────────────────

/** an interval counts a person as planned when they do productive work for at least this share of it (plan §8) */
export const PLANNED_SHARE = 0.6;

/** One shift as coverage sees it: its span and the stretches inside it that are not productive work */
export interface CoverageShift {
  startMs: number;
  endMs: number;
  away: readonly { startMs: number; endMs: number }[];
}

const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number) =>
  Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));

/**
 * People planned per 15 minutes, keyed by the interval's start in epoch milliseconds: a person counts in an
 * interval when productive time covers at least {@link PLANNED_SHARE} of it. Intervals are UTC quarter hours,
 * which are also the quarter hours of every real time zone.
 */
export function plannedByInterval(shifts: readonly CoverageShift[]): Map<number, number> {
  const planned = new Map<number, number>();
  const needed = PLANNED_SHARE * INTERVAL_MS;
  for (const shift of shifts) {
    if (shift.endMs <= shift.startMs) continue;
    const first = Math.floor(shift.startMs / INTERVAL_MS) * INTERVAL_MS;
    for (let start = first; start < shift.endMs; start += INTERVAL_MS) {
      const end = start + INTERVAL_MS;
      let productive = overlap(start, end, shift.startMs, shift.endMs);
      for (const away of shift.away)
        productive -= overlap(start, end, Math.max(away.startMs, shift.startMs), away.endMs);
      if (productive >= needed - EPSILON) planned.set(start, (planned.get(start) ?? 0) + 1);
    }
  }
  return planned;
}

/** What one planning group's forecast asks for in one interval, as the projected SL reads it */
export interface GroupIntervalNeed {
  /** people to schedule, all channels */
  scheduled: number;
  /** people on the floor, all channels */
  onFloor: number;
  /** people on the floor for voice */
  voiceOnFloor: number;
  voiceVolume: number;
  voiceAhtSec: number;
  slThresholdSec: number;
}

/**
 * Projected voice service level of one interval from the people planned (plan §8, projected SL): the planned
 * people are shared between the groups and channels in proportion to what each asks for, the share of the
 * floor that a schedule loses to shrinkage is taken off the same way it was added, and Erlang C answers
 * for the voice share. Answers the calls offered and the calls answered within the threshold, so days add up.
 */
export function projectedVoice(
  planned: number,
  needs: readonly GroupIntervalNeed[],
): { offered: number; withinSl: number } {
  const required = needs.reduce((sum, need) => sum + need.scheduled, 0);
  let offered = 0;
  let withinSl = 0;
  for (const need of needs) {
    if (need.voiceVolume <= 0) continue;
    offered += need.voiceVolume;
    // calls that take no time are answered at once, as queueOutcome says for zero Erlangs
    if (need.voiceAhtSec <= 0) {
      withinSl += need.voiceVolume;
      continue;
    }
    if (required <= 0) continue;
    const agents = Math.min(
      STAFF_MAX,
      Math.floor((planned * need.voiceOnFloor) / required + EPSILON),
    );
    const erlangs = (need.voiceVolume * need.voiceAhtSec) / INTERVAL_SEC;
    withinSl +=
      need.voiceVolume *
      queueOutcome(agents, erlangs, need.voiceAhtSec, need.slThresholdSec).serviceLevel;
  }
  return { offered, withinSl };
}
