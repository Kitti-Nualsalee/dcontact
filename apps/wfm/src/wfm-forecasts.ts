/**
 * #1222 — W4 round one (plan §5.1, §6.2, §8): interval statistics, history imports, special days, forecast
 * profiles, forecasts and staffing requirements. The arithmetic lives in `wfm-forecast-rules.ts`; this module
 * reads and writes the rows.
 *
 * - Forecasts read `wfm_interval_stats` only (ADR-008 item 6). The WFM service rolls the work of each planning
 *   group's queues up into it (`rollupAll`); a history file fills the past the system never saw. A measured
 *   (ACTUAL) interval always wins over an imported one.
 * - A run is synchronous in round one: four weeks of six channels is ~16k intervals and a few hundred
 *   milliseconds of arithmetic, so `wfm_jobs` waits for the solver of W5. A run keeps every interval the planner
 *   typed or imported and only refreshes the model value kept under it.
 * - Roles are checked at the API (admin or `wfm_planner`), like the rest of the planning pages.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  AHT_LIMIT_SEC,
  FORECAST_VOLUME_LIMIT,
  HISTORY_IMPORT_MAX_BYTES,
  HistoryFileError,
  INTERVAL_MS,
  WFM_CHANNELS,
  forecastModel,
  intervalsOfDay,
  isWfmChannel,
  parseHistoryCsv,
  plannedByInterval,
  projectedVoice,
  selects,
  staffChannel,
  channelAccuracy,
  type AccuracySlot,
  type ChannelAccuracy,
  type BulkSelection,
  type CoverageShift,
  type GroupIntervalNeed,
  type HistoryInterval,
  type HistoryRowError,
  type IntervalStaffing,
  type StaffingTargets,
  type WfmChannel,
} from './wfm-forecast-rules.js';
import {
  addDays,
  isLocalTime,
  localDateAt,
  localMinutesAt,
  minutesOfLocalTime,
  wallClockToUtc,
} from './wfm-time.js';
import type { ShiftSegment } from './wfm-rules.js';
import {
  WfmError,
  fromDate,
  localDate,
  name,
  record,
  toDate,
  uniqueViolation,
  uuid,
  version,
  type WfmActor,
} from './wfm-scheduling.js';

type Tx = Prisma.TransactionClient;

export type ForecastStatus = 'DRAFT' | 'RUNNING' | 'READY' | 'IN_USE' | 'ARCHIVED' | 'FAILED';
export type ForecastIntervalSource = 'MODEL' | 'MANUAL' | 'IMPORT';

export interface ForecastProfileView extends StaffingTargetsView {
  id: string;
  name: string;
  /** null = the planning group's chat concurrency */
  chatConcurrency: number | null;
  version: number;
}

interface StaffingTargetsView {
  slTargetPct: number;
  slThresholdSec: number;
  maxOccupancyPct: number;
  shrinkagePct: number;
  chatSlowdownPct: number;
  deferrableSlaHours: number;
}

export interface SpecialDayView {
  id: string;
  /** null = every planning group */
  groupId: string | null;
  dateLocal: string;
  name: string;
  volumeFactor: number;
  ahtFactor: number;
  excludeFromHistory: boolean;
  version: number;
}

export interface HistoryImportView {
  id: string;
  groupId: string;
  createdAt: string;
  status: 'COMPLETED' | 'REJECTED';
  rowCount: number;
  acceptedCount: number;
  skippedCount: number;
  errorCount: number;
  errors: HistoryRowError[];
  firstInterval: string | null;
  lastInterval: string | null;
}

export interface IntervalStatView {
  channel: WfmChannel;
  intervalStart: string;
  offered: number;
  handled: number;
  abandoned: number;
  answeredInSl: number;
  ahtSec: number;
  source: 'ACTUAL' | 'IMPORT';
}

export interface ForecastView extends StaffingTargets {
  id: string;
  groupId: string;
  name: string;
  startDate: string;
  endDate: string;
  weeks: number;
  channels: WfmChannel[];
  historyWeeks: number;
  historyDays: number;
  historyWeeksUsed: number;
  status: ForecastStatus;
  profileId: string | null;
  lastRunAt: string | null;
  version: number;
}

export interface ForecastIntervalView {
  channel: WfmChannel;
  intervalStart: string;
  dateLocal: string;
  /** wall clock of the group's site, minutes from midnight */
  minuteLocal: number;
  volume: number;
  ahtSec: number;
  source: ForecastIntervalSource;
  modelVolume: number | null;
  modelAhtSec: number | null;
}

export interface StaffingRequirementView extends IntervalStaffing {
  channel: WfmChannel;
  intervalStart: string;
}

export interface ForecastAccuracy {
  /** per local date and channel, only for days that have passed */
  byDay: {
    dateLocal: string;
    channel: WfmChannel;
    actual: number;
    forecast: number;
    wapePct: number | null;
  }[];
  byChannel: { channel: WfmChannel; actual: number; forecast: number; wapePct: number | null }[];
}

export type ForecastChannelAccuracy = ChannelAccuracy & { channel: WfmChannel };

/** #1222 the report "forecast against actual" of one forecast */
export interface ForecastAccuracyReport {
  forecast: ForecastView;
  timezone: string;
  /** the last day compared; null while the forecast's first day has not passed */
  passedEnd: string | null;
  channels: ForecastChannelAccuracy[];
}

export interface ForecastDetail {
  forecast: ForecastView;
  timezone: string;
  intervals: ForecastIntervalView[];
  requirements: StaffingRequirementView[];
  accuracy: ForecastAccuracy;
}

/** a site of several groups over four weeks reads tens of thousands of interval rows */
const STAFFING_TIMEOUT_MS = 20_000;

const SELECTION_FIELDS = new Set([
  'channels',
  'fromDate',
  'toDate',
  'fromLocal',
  'toLocal',
  'weekdays',
]);

export interface ScheduleStaffingInterval {
  intervalStart: string;
  /** wall clock of the site, minutes from midnight */
  minuteLocal: number;
  /** people to schedule, from the IN_USE forecasts */
  required: number;
  /** people the schedule plans on productive work for at least 60% of the interval */
  planned: number;
}

export interface ScheduleStaffingDay {
  dateLocal: string;
  requiredPeak: number;
  /** intervals that ask for at least one person */
  requiredIntervals: number;
  /** intervals with fewer people planned than required */
  shortIntervals: number;
  /** required person-intervals that are planned, in percent; null when nothing is required */
  coveragePct: number | null;
  /** lowest planned − required over the intervals a forecast covers; null when no forecast covers the day */
  minNet: number | null;
  /** voice calls expected to be answered within the threshold, in percent; null without voice work */
  projectedSlPct: number | null;
  /** only intervals where something is required or planned */
  intervals: ScheduleStaffingInterval[];
}

export interface ScheduleStaffingView {
  scheduleId: string;
  timezone: string;
  /** the IN_USE forecasts that speak for at least one interval */
  forecasts: { id: string; name: string; groupId: string }[];
  /** active planning groups of the site with no IN_USE forecast in the schedule's dates */
  groupsWithoutForecast: { id: string; name: string }[];
  days: ScheduleStaffingDay[];
}

export const FORECAST_EDIT_MAX = 2000;
export const INTERVAL_STATS_DAYS_MAX = 31;
export const HISTORY_ERRORS_KEPT = 50;
/** the service re-reads this much of the past every round: work queued then may still be answered or end (8 days
 * covers the longest deferrable SLA, 168 hours) */
export const ROLLUP_REREAD_MS = 8 * 86_400_000;
/** one transaction of a rollup covers at most a week */
export const ROLLUP_CHUNK_MS = 7 * 86_400_000;
/** how far back the first rollup of a group reaches: the longest history a forecast reads (13 weeks) */
export const ROLLUP_BACKFILL_MS = 13 * 7 * 86_400_000;

const DEFAULT_TARGETS = {
  slTargetPct: 80,
  slThresholdSec: 20,
  maxOccupancyPct: 85,
  chatSlowdownPct: 20,
  deferrableSlaHours: 24,
};

// ───────────────────────────── input helpers ─────────────────────────────

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new WfmError('INVALID_INPUT', field);
  return value;
}

function decimal(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new WfmError('INVALID_INPUT', field);
  return Math.round(value * 100) / 100;
}

function optional<T>(
  body: Record<string, unknown>,
  key: string,
  read: (value: unknown) => T,
): T | undefined {
  return body[key] === undefined ? undefined : read(body[key]);
}

function channelList(value: unknown, field = 'channels'): WfmChannel[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > WFM_CHANNELS.length)
    throw new WfmError('INVALID_INPUT', field);
  const out: WfmChannel[] = [];
  for (const item of value) {
    if (!isWfmChannel(item) || out.includes(item)) throw new WfmError('INVALID_INPUT', field);
    out.push(item);
  }
  // a stable order, whatever the client sent
  return WFM_CHANNELS.filter((channel) => out.includes(channel));
}

/** the target fields a profile and a forecast share; `partial` = only the ones present */
function targetFields(
  body: Record<string, unknown>,
): Partial<StaffingTargetsView> & { chatConcurrency?: number | null } {
  return {
    slTargetPct: optional(body, 'slTargetPct', (v) => integer(v, 'slTargetPct', 1, 100)),
    slThresholdSec: optional(body, 'slThresholdSec', (v) => integer(v, 'slThresholdSec', 1, 3600)),
    maxOccupancyPct: optional(body, 'maxOccupancyPct', (v) =>
      integer(v, 'maxOccupancyPct', 50, 100),
    ),
    shrinkagePct: optional(body, 'shrinkagePct', (v) => integer(v, 'shrinkagePct', 0, 90)),
    chatConcurrency: optional(body, 'chatConcurrency', (v) =>
      v === null ? null : integer(v, 'chatConcurrency', 1, 20),
    ),
    chatSlowdownPct: optional(body, 'chatSlowdownPct', (v) =>
      integer(v, 'chatSlowdownPct', 0, 100),
    ),
    deferrableSlaHours: optional(body, 'deferrableSlaHours', (v) =>
      integer(v, 'deferrableSlaHours', 1, 168),
    ),
  };
}

function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ───────────────────────────── row mapping ─────────────────────────────

type ProfileRow = Prisma.WfmForecastProfileGetPayload<object>;
type SpecialDayRow = Prisma.WfmSpecialDayGetPayload<object>;
type ImportRow = Prisma.WfmHistoryImportGetPayload<object>;
type ForecastRow = Prisma.WfmForecastGetPayload<object>;

function profileView(row: ProfileRow): ForecastProfileView {
  return {
    id: row.id,
    name: row.name,
    slTargetPct: row.slTargetPct,
    slThresholdSec: row.slThresholdSec,
    maxOccupancyPct: row.maxOccupancyPct,
    shrinkagePct: row.shrinkagePct,
    chatConcurrency: row.chatConcurrency,
    chatSlowdownPct: row.chatSlowdownPct,
    deferrableSlaHours: row.deferrableSlaHours,
    version: row.version,
  };
}

function specialDayView(row: SpecialDayRow): SpecialDayView {
  return {
    id: row.id,
    groupId: row.groupId,
    dateLocal: fromDate(row.dateLocal),
    name: row.name,
    volumeFactor: Number(row.volumeFactor),
    ahtFactor: Number(row.ahtFactor),
    excludeFromHistory: row.excludeFromHistory,
    version: row.version,
  };
}

function importView(row: ImportRow): HistoryImportView {
  return {
    id: row.id,
    groupId: row.groupId,
    createdAt: row.createdAt.toISOString(),
    status: row.status as HistoryImportView['status'],
    rowCount: row.rowCount,
    acceptedCount: row.acceptedCount,
    skippedCount: row.skippedCount,
    errorCount: row.errorCount,
    errors: row.errors as unknown as HistoryRowError[],
    firstInterval: row.firstInterval?.toISOString() ?? null,
    lastInterval: row.lastInterval?.toISOString() ?? null,
  };
}

const round2 = (value: number) => Math.round(value * 100) / 100;

function forecastView(row: ForecastRow): ForecastView {
  return {
    id: row.id,
    groupId: row.groupId,
    name: row.name,
    startDate: fromDate(row.startDate),
    endDate: fromDate(row.endDate),
    weeks: row.weeks,
    channels: row.channels.filter(isWfmChannel),
    historyWeeks: row.historyWeeks,
    historyDays: row.historyDays,
    // calculated before the column existed: the days are all there is until the next run
    historyWeeksUsed: row.historyWeeksUsed ?? Math.floor(row.historyDays / 7),
    status: row.status as ForecastStatus,
    slTargetPct: row.slTargetPct,
    slThresholdSec: row.slThresholdSec,
    maxOccupancyPct: row.maxOccupancyPct,
    shrinkagePct: row.shrinkagePct,
    chatConcurrency: row.chatConcurrency,
    chatSlowdownPct: row.chatSlowdownPct,
    deferrableSlaHours: row.deferrableSlaHours,
    profileId: row.profileId,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    version: row.version,
  };
}

function targetsOf(row: ForecastRow): StaffingTargets {
  return {
    slTargetPct: row.slTargetPct,
    slThresholdSec: row.slThresholdSec,
    maxOccupancyPct: row.maxOccupancyPct,
    shrinkagePct: row.shrinkagePct,
    chatConcurrency: row.chatConcurrency,
    chatSlowdownPct: row.chatSlowdownPct,
    deferrableSlaHours: row.deferrableSlaHours,
  };
}

/** the working copy of one interval while a forecast is computed or edited */
interface Slot {
  channel: WfmChannel;
  intervalStart: Date;
  dateLocal: string;
  volume: number;
  ahtSec: number;
  source: ForecastIntervalSource;
  modelVolume: number | null;
  modelAhtSec: number | null;
}

const slotKey = (channel: string, instant: Date) => `${channel}|${instant.getTime()}`;

export class WfmForecasting {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(tenantId: string, work: (tx: Tx) => Promise<T>, timeout?: number): Promise<T> {
    return withTenantDatabaseTransaction(
      this.database,
      tenantId,
      work,
      timeout ? { timeout } : undefined,
    );
  }

  private async group(tx: Tx, groupId: string) {
    const group = await tx.wfmPlanningGroup.findUnique({ where: { id: groupId } });
    if (!group) throw new WfmError('PLANNING_GROUP_NOT_FOUND', 'groupId');
    const site = await tx.site.findUnique({
      where: { id: group.siteId },
      select: { timezone: true },
    });
    return { ...group, timezone: site?.timezone ?? 'UTC' };
  }

  // ───────────────────────────── profiles ─────────────────────────────

  listProfiles(actor: WfmActor): Promise<ForecastProfileView[]> {
    return this.run(actor.tenantId, async (tx) =>
      (await tx.wfmForecastProfile.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] })).map(
        profileView,
      ),
    );
  }

  createProfile(actor: WfmActor, input: unknown): Promise<ForecastProfileView> {
    const body = record(input);
    const data = { name: name(body.name), ...defined(targetFields(body)) };
    return this.run(actor.tenantId, async (tx) => {
      try {
        return profileView(
          await tx.wfmForecastProfile.create({
            data: { id: randomUUID(), tenantId: actor.tenantId, ...data },
          }),
        );
      } catch (error) {
        if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
        throw error;
      }
    });
  }

  updateProfile(actor: WfmActor, profileId: string, input: unknown): Promise<ForecastProfileView> {
    const id = uuid(profileId, 'profileId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const data = defined({ name: optional(body, 'name', (v) => name(v)), ...targetFields(body) });
    return this.run(actor.tenantId, async (tx) => {
      try {
        const updated = await tx.wfmForecastProfile.updateMany({
          where: { id, version: expected },
          data: { ...data, version: { increment: 1 }, updatedAt: this.now() },
        });
        if (!updated.count) {
          const exists = await tx.wfmForecastProfile.count({ where: { id } });
          throw new WfmError(
            exists ? 'VERSION_CONFLICT' : 'PROFILE_NOT_FOUND',
            exists ? undefined : 'profileId',
          );
        }
      } catch (error) {
        if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
        throw error;
      }
      return profileView(await tx.wfmForecastProfile.findUniqueOrThrow({ where: { id } }));
    });
  }

  // ───────────────────────────── special days ─────────────────────────────

  listSpecialDays(
    actor: WfmActor,
    query: { groupId?: unknown; from?: unknown; to?: unknown },
  ): Promise<SpecialDayView[]> {
    const groupId = query.groupId === undefined ? undefined : uuid(query.groupId, 'groupId');
    const from = query.from === undefined ? undefined : localDate(query.from, 'from');
    const to = query.to === undefined ? undefined : localDate(query.to, 'to');
    return this.run(actor.tenantId, async (tx) =>
      (
        await tx.wfmSpecialDay.findMany({
          where: {
            ...(groupId ? { OR: [{ groupId }, { groupId: null }] } : {}),
            ...(from || to
              ? {
                  dateLocal: {
                    ...(from ? { gte: toDate(from) } : {}),
                    ...(to ? { lte: toDate(to) } : {}),
                  },
                }
              : {}),
          },
          orderBy: [{ dateLocal: 'asc' }, { id: 'asc' }],
          take: 1000,
        })
      ).map(specialDayView),
    );
  }

  createSpecialDay(actor: WfmActor, input: unknown): Promise<SpecialDayView> {
    const body = record(input);
    const groupId =
      body.groupId === undefined || body.groupId === null ? null : uuid(body.groupId, 'groupId');
    const data = {
      groupId,
      dateLocal: toDate(localDate(body.dateLocal, 'dateLocal')),
      name: name(body.name),
      ...defined({
        volumeFactor: optional(body, 'volumeFactor', (v) => decimal(v, 'volumeFactor', 0, 10)),
        ahtFactor: optional(body, 'ahtFactor', (v) => decimal(v, 'ahtFactor', 0.1, 5)),
        excludeFromHistory: optional(body, 'excludeFromHistory', (v) => {
          if (typeof v !== 'boolean') throw new WfmError('INVALID_INPUT', 'excludeFromHistory');
          return v;
        }),
      }),
    };
    return this.run(actor.tenantId, async (tx) => {
      if (groupId) await this.group(tx, groupId);
      try {
        return specialDayView(
          await tx.wfmSpecialDay.create({
            data: { id: randomUUID(), tenantId: actor.tenantId, ...data },
          }),
        );
      } catch (error) {
        if (uniqueViolation(error)) throw new WfmError('SPECIAL_DAY_TAKEN', 'dateLocal');
        throw error;
      }
    });
  }

  updateSpecialDay(actor: WfmActor, specialDayId: string, input: unknown): Promise<SpecialDayView> {
    const id = uuid(specialDayId, 'specialDayId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const data = defined({
      name: optional(body, 'name', (v) => name(v)),
      volumeFactor: optional(body, 'volumeFactor', (v) => decimal(v, 'volumeFactor', 0, 10)),
      ahtFactor: optional(body, 'ahtFactor', (v) => decimal(v, 'ahtFactor', 0.1, 5)),
      excludeFromHistory: optional(body, 'excludeFromHistory', (v) => {
        if (typeof v !== 'boolean') throw new WfmError('INVALID_INPUT', 'excludeFromHistory');
        return v;
      }),
    });
    return this.run(actor.tenantId, async (tx) => {
      const updated = await tx.wfmSpecialDay.updateMany({
        where: { id, version: expected },
        data: { ...data, version: { increment: 1 }, updatedAt: this.now() },
      });
      if (!updated.count) await this.missingSpecialDay(tx, id);
      return specialDayView(await tx.wfmSpecialDay.findUniqueOrThrow({ where: { id } }));
    });
  }

  deleteSpecialDay(actor: WfmActor, specialDayId: string, input: unknown): Promise<{ id: string }> {
    const id = uuid(specialDayId, 'specialDayId');
    const expected = version(record(input).expectedVersion);
    return this.run(actor.tenantId, async (tx) => {
      const deleted = await tx.wfmSpecialDay.deleteMany({ where: { id, version: expected } });
      if (!deleted.count) await this.missingSpecialDay(tx, id);
      return { id };
    });
  }

  private async missingSpecialDay(tx: Tx, id: string): Promise<never> {
    const exists = await tx.wfmSpecialDay.count({ where: { id } });
    throw new WfmError(
      exists ? 'VERSION_CONFLICT' : 'SPECIAL_DAY_NOT_FOUND',
      exists ? undefined : 'specialDayId',
    );
  }

  // ───────────────────────────── history ─────────────────────────────

  /**
   * Loads a history file into the group's interval statistics. A file whose header is wrong is rejected whole
   * (recorded as REJECTED, answered 400); bad rows are skipped and reported by line and field; an interval the system
   * measured itself is never overwritten.
   */
  async importHistory(
    actor: WfmActor,
    groupIdInput: unknown,
    bytes: Buffer,
  ): Promise<HistoryImportView> {
    const groupId = uuid(groupIdInput, 'groupId');
    if (bytes.length === 0) throw new WfmError('HISTORY_FILE_INVALID', 'file');
    if (bytes.length > HISTORY_IMPORT_MAX_BYTES) throw new WfmError('HISTORY_FILE_INVALID', 'size');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new WfmError('HISTORY_FILE_INVALID', 'encoding');
    }
    const outcome = await this.run(
      actor.tenantId,
      async (tx): Promise<HistoryImportView | { rejected: string }> => {
        const group = await this.group(tx, groupId);
        const id = randomUUID();
        let parsed;
        try {
          parsed = parseHistoryCsv(text, group.timezone, this.now());
        } catch (error) {
          if (!(error instanceof HistoryFileError)) throw error;
          // the file is recorded as REJECTED (committed), then the caller gets the reason
          await tx.wfmHistoryImport.create({
            data: {
              id,
              tenantId: actor.tenantId,
              groupId,
              uploadedByUserId: actor.userId,
              status: 'REJECTED',
              rowCount: 0,
              acceptedCount: 0,
              skippedCount: 0,
              // no row was read: the counts stay 0, the reason is in `errors`
              errorCount: 0,
              errors: [{ line: 1, field: error.field, code: 'INVALID' }],
            },
          });
          return { rejected: error.field };
        }
        const measured = new Set<string>();
        if (parsed.rows.length) {
          const times = parsed.rows.map((row) => row.intervalStart.getTime());
          const actual = await tx.wfmIntervalStat.findMany({
            where: {
              groupId,
              source: 'ACTUAL',
              intervalStart: {
                gte: new Date(Math.min(...times)),
                lte: new Date(Math.max(...times)),
              },
            },
            select: { channel: true, intervalStart: true },
          });
          for (const row of actual) measured.add(slotKey(row.channel, row.intervalStart));
        }
        const accepted = parsed.rows.filter(
          (row) => !measured.has(slotKey(row.channel, row.intervalStart)),
        );
        const times = accepted.map((row) => row.intervalStart.getTime());
        const created = await tx.wfmHistoryImport.create({
          data: {
            id,
            tenantId: actor.tenantId,
            groupId,
            uploadedByUserId: actor.userId,
            status: 'COMPLETED',
            rowCount: parsed.rowCount,
            acceptedCount: accepted.length,
            skippedCount: parsed.rows.length - accepted.length,
            errorCount: parsed.errors.length,
            errors: parsed.errors.slice(0, HISTORY_ERRORS_KEPT) as unknown as Prisma.InputJsonValue,
            firstInterval: times.length ? new Date(Math.min(...times)) : null,
            lastInterval: times.length ? new Date(Math.max(...times)) : null,
          },
        });
        // one statement per 1000 rows; an IMPORT row replaces an earlier IMPORT row, never an ACTUAL one
        for (let i = 0; i < accepted.length; i += 1000) {
          const chunk = accepted.slice(i, i + 1000);
          const values = chunk.map(
            (
              row,
            ) => Prisma.sql`(${actor.tenantId}::uuid, ${groupId}::uuid, ${row.channel}, ${row.intervalStart},
              ${row.offered}, ${row.handled}, ${row.abandoned}, ${row.answeredInSl}, ${row.ahtSec}, ${row.acwSec},
              'IMPORT', ${id}::uuid)`,
          );
          await tx.$executeRaw`
            INSERT INTO wfm_interval_stats (tenant_id, group_id, channel, interval_start, offered, handled,
              abandoned, answered_in_sl, aht_sec, acw_sec, source, import_id)
            VALUES ${Prisma.join(values)}
            ON CONFLICT (tenant_id, group_id, channel, interval_start) DO UPDATE SET
              offered = EXCLUDED.offered, handled = EXCLUDED.handled, abandoned = EXCLUDED.abandoned,
              answered_in_sl = EXCLUDED.answered_in_sl, aht_sec = EXCLUDED.aht_sec, acw_sec = EXCLUDED.acw_sec,
              import_id = EXCLUDED.import_id, updated_at = clock_timestamp()
            WHERE wfm_interval_stats.source = 'IMPORT'`;
        }
        return importView(created);
      },
      60_000,
    );
    if ('rejected' in outcome) throw new WfmError('HISTORY_FILE_INVALID', outcome.rejected);
    return outcome;
  }

  listImports(actor: WfmActor, groupIdInput: unknown): Promise<HistoryImportView[]> {
    const groupId = uuid(groupIdInput, 'groupId');
    return this.run(actor.tenantId, async (tx) =>
      (
        await tx.wfmHistoryImport.findMany({
          where: { groupId },
          orderBy: { createdAt: 'desc' },
          take: 50,
        })
      ).map(importView),
    );
  }

  /** The measured and imported intervals of a group over at most 31 local days, for the history chart */
  listIntervalStats(
    actor: WfmActor,
    query: { groupId?: unknown; from?: unknown; to?: unknown },
  ): Promise<{ timezone: string; items: IntervalStatView[] }> {
    const groupId = uuid(query.groupId, 'groupId');
    const from = localDate(query.from, 'from');
    const to = localDate(query.to, 'to');
    if (to < from || addDays(from, INTERVAL_STATS_DAYS_MAX - 1) < to)
      throw new WfmError('INVALID_INPUT', 'to');
    return this.run(actor.tenantId, async (tx) => {
      const group = await this.group(tx, groupId);
      const rows = await tx.wfmIntervalStat.findMany({
        where: {
          groupId,
          intervalStart: {
            gte: wallClockToUtc(group.timezone, from, 0),
            lt: wallClockToUtc(group.timezone, addDays(to, 1), 0),
          },
        },
        orderBy: [{ intervalStart: 'asc' }, { channel: 'asc' }],
      });
      return {
        timezone: group.timezone,
        items: rows.map((row) => ({
          channel: row.channel as WfmChannel,
          intervalStart: row.intervalStart.toISOString(),
          offered: row.offered,
          handled: row.handled,
          abandoned: row.abandoned,
          answeredInSl: row.answeredInSl,
          ahtSec: row.ahtSec,
          source: row.source as IntervalStatView['source'],
        })),
      };
    });
  }

  // ───────────────────────────── forecasts ─────────────────────────────

  list(actor: WfmActor, query: { groupId?: unknown } = {}): Promise<ForecastView[]> {
    const groupId = query.groupId === undefined ? undefined : uuid(query.groupId, 'groupId');
    return this.run(actor.tenantId, async (tx) =>
      (
        await tx.wfmForecast.findMany({
          where: groupId ? { groupId } : {},
          orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
          take: 200,
        })
      ).map(forecastView),
    );
  }

  /**
   * Creates a forecast and runs the model at once (step 1 of the wizard): the targets come from the profile,
   * then from the group (shrinkage, chat concurrency), then the defaults; any field in the body wins.
   */
  create(actor: WfmActor, input: unknown): Promise<ForecastDetail> {
    const body = record(input);
    const groupId = uuid(body.groupId, 'groupId');
    const forecastName = name(body.name);
    const startDate = localDate(body.startDate, 'startDate');
    const weeks = integer(body.weeks, 'weeks', 1, 4);
    const channels = channelList(body.channels);
    const historyWeeks =
      body.historyWeeks === undefined ? 8 : integer(body.historyWeeks, 'historyWeeks', 4, 13);
    const profileId =
      body.profileId === undefined || body.profileId === null
        ? null
        : uuid(body.profileId, 'profileId');
    const overrides = defined(targetFields(body));
    if (overrides.chatConcurrency === null) delete overrides.chatConcurrency;
    return this.run(
      actor.tenantId,
      async (tx) => {
        const group = await this.group(tx, groupId);
        if (!group.isActive) throw new WfmError('PLANNING_GROUP_INACTIVE', 'groupId');
        const profile = profileId
          ? await tx.wfmForecastProfile.findUnique({ where: { id: profileId } })
          : null;
        if (profileId && !profile) throw new WfmError('PROFILE_NOT_FOUND', 'profileId');
        const id = randomUUID();
        const row = await tx.wfmForecast.create({
          data: {
            id,
            tenantId: actor.tenantId,
            groupId,
            name: forecastName,
            startDate: toDate(startDate),
            weeks,
            endDate: toDate(addDays(startDate, weeks * 7 - 1)),
            channels,
            historyWeeks,
            status: 'READY',
            slTargetPct:
              overrides.slTargetPct ?? profile?.slTargetPct ?? DEFAULT_TARGETS.slTargetPct,
            slThresholdSec:
              overrides.slThresholdSec ?? profile?.slThresholdSec ?? DEFAULT_TARGETS.slThresholdSec,
            maxOccupancyPct:
              overrides.maxOccupancyPct ??
              profile?.maxOccupancyPct ??
              DEFAULT_TARGETS.maxOccupancyPct,
            shrinkagePct:
              overrides.shrinkagePct ?? profile?.shrinkagePct ?? group.defaultShrinkagePct,
            chatConcurrency:
              overrides.chatConcurrency ?? profile?.chatConcurrency ?? group.chatConcurrency,
            chatSlowdownPct:
              overrides.chatSlowdownPct ??
              profile?.chatSlowdownPct ??
              DEFAULT_TARGETS.chatSlowdownPct,
            deferrableSlaHours:
              overrides.deferrableSlaHours ??
              profile?.deferrableSlaHours ??
              DEFAULT_TARGETS.deferrableSlaHours,
            profileId,
            createdByUserId: actor.userId,
          },
        });
        const ran = await this.runModel(tx, row, group.timezone, new Map());
        return this.detail(tx, ran, group.timezone);
      },
      30_000,
    );
  }

  get(actor: WfmActor, forecastId: string): Promise<ForecastDetail> {
    const id = uuid(forecastId, 'forecastId');
    return this.run(actor.tenantId, async (tx) => {
      const row = await this.forecast(tx, id);
      const group = await this.group(tx, row.groupId);
      return this.detail(tx, row, group.timezone);
    });
  }

  /** #1222 the report "forecast against actual"; reads only wfm_interval_stats (ADR-008 item 6) */
  accuracy(actor: WfmActor, forecastId: string): Promise<ForecastAccuracyReport> {
    const id = uuid(forecastId, 'forecastId');
    return this.run(actor.tenantId, async (tx) => {
      const row = await this.forecast(tx, id);
      const group = await this.group(tx, row.groupId);
      const slots = await this.slots(tx, row);
      return {
        forecast: forecastView(row),
        timezone: group.timezone,
        ...(await this.accuracyOf(tx, row, group.timezone, slots)),
      };
    });
  }

  /** The staffing rows only, with a total per local day (the "people needed" row of the schedule) */
  requirements(
    actor: WfmActor,
    forecastId: string,
  ): Promise<{ forecast: ForecastView; timezone: string; items: StaffingRequirementView[] }> {
    const id = uuid(forecastId, 'forecastId');
    return this.run(actor.tenantId, async (tx) => {
      const row = await this.forecast(tx, id);
      const group = await this.group(tx, row.groupId);
      return {
        forecast: forecastView(row),
        timezone: group.timezone,
        items: await this.requirementRows(tx, id),
      };
    });
  }

  /** Renames or changes the targets; the staffing is recomputed from the same intervals */
  update(actor: WfmActor, forecastId: string, input: unknown): Promise<ForecastDetail> {
    const id = uuid(forecastId, 'forecastId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const fields = defined({ name: optional(body, 'name', (v) => name(v)), ...targetFields(body) });
    if (fields.chatConcurrency === null) throw new WfmError('INVALID_INPUT', 'chatConcurrency');
    return this.edit(actor, id, expected, async (tx, row, timezone) => {
      const updated = await tx.wfmForecast.update({
        where: { id },
        data: { ...(fields as Prisma.WfmForecastUpdateInput) },
      });
      if (Object.keys(fields).some((key) => key !== 'name')) {
        await this.restaff(tx, updated, await this.slots(tx, updated));
      }
      return updated ?? row;
    });
  }

  /** Runs the model again over fresh history; typed and imported intervals stay, their model value is refreshed */
  rerun(actor: WfmActor, forecastId: string, input: unknown): Promise<ForecastDetail> {
    const id = uuid(forecastId, 'forecastId');
    const expected = version(record(input).expectedVersion);
    return this.edit(actor, id, expected, async (tx, row, timezone) => {
      const kept = new Map(
        (await this.slots(tx, row))
          .filter((slot) => slot.source !== 'MODEL')
          .map((slot) => [slotKey(slot.channel, slot.intervalStart), slot]),
      );
      return this.runModel(tx, row, timezone, kept);
    });
  }

  /** Sets the volume and/or AHT of single intervals (at most 2000 at once); they become MANUAL */
  editIntervals(actor: WfmActor, forecastId: string, input: unknown): Promise<ForecastDetail> {
    const id = uuid(forecastId, 'forecastId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    if (
      !Array.isArray(body.changes) ||
      body.changes.length === 0 ||
      body.changes.length > FORECAST_EDIT_MAX
    )
      throw new WfmError('INVALID_INPUT', 'changes');
    const changes = body.changes.map((value, index) => {
      const change = record(value);
      const field = `changes[${index}]`;
      if (!isWfmChannel(change.channel)) throw new WfmError('INVALID_INPUT', `${field}.channel`);
      const instant =
        typeof change.intervalStart === 'string' ? new Date(change.intervalStart) : null;
      if (!instant || Number.isNaN(instant.getTime()))
        throw new WfmError('INVALID_INPUT', `${field}.intervalStart`);
      const volume = optional(change, 'volume', (v) =>
        decimal(v, `${field}.volume`, 0, FORECAST_VOLUME_LIMIT),
      );
      const ahtSec = optional(change, 'ahtSec', (v) => integer(v, `${field}.ahtSec`, 0, 86_400));
      if (volume === undefined && ahtSec === undefined) throw new WfmError('INVALID_INPUT', field);
      return { key: slotKey(change.channel, instant), field, volume, ahtSec };
    });
    return this.edit(actor, id, expected, async (tx, row, timezone) => {
      const slots = await this.slots(tx, row);
      const byKey = new Map(slots.map((slot) => [slotKey(slot.channel, slot.intervalStart), slot]));
      const touched: Slot[] = [];
      for (const change of changes) {
        const slot = byKey.get(change.key);
        if (!slot) throw new WfmError('INVALID_INPUT', `${change.field}.intervalStart`);
        if (change.volume !== undefined) slot.volume = change.volume;
        if (change.ahtSec !== undefined) slot.ahtSec = change.ahtSec;
        slot.source = 'MANUAL';
        touched.push(slot);
      }
      await this.writeSlots(tx, row, touched);
      await this.restaff(tx, row, slots);
      return row;
    });
  }

  /**
   * Changes many intervals at once (plan §6.2): SCALE by a percentage, SET a value, or RESET to what the model
   * said. The selection is channels × local dates × a wall-clock range × weekdays.
   */
  bulkEdit(
    actor: WfmActor,
    forecastId: string,
    input: unknown,
  ): Promise<ForecastDetail & { changed: number }> {
    const id = uuid(forecastId, 'forecastId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const kind = body.kind;
    if (kind !== 'SCALE' && kind !== 'SET' && kind !== 'RESET')
      throw new WfmError('INVALID_INPUT', 'kind');
    const volumePct =
      kind === 'SCALE'
        ? optional(body, 'volumePct', (v) => decimal(v, 'volumePct', -100, 1000))
        : undefined;
    const ahtPct =
      kind === 'SCALE'
        ? optional(body, 'ahtPct', (v) => decimal(v, 'ahtPct', -90, 1000))
        : undefined;
    const volume =
      kind === 'SET'
        ? optional(body, 'volume', (v) => decimal(v, 'volume', 0, FORECAST_VOLUME_LIMIT))
        : undefined;
    const ahtSec =
      kind === 'SET' ? optional(body, 'ahtSec', (v) => integer(v, 'ahtSec', 0, 86_400)) : undefined;
    if (kind === 'SCALE' && volumePct === undefined && ahtPct === undefined)
      throw new WfmError('INVALID_INPUT', 'volumePct');
    if (kind === 'SET' && volume === undefined && ahtSec === undefined)
      throw new WfmError('INVALID_INPUT', 'volume');
    const selectionInput = record(body.selection);
    let changed = 0;
    return this.edit(actor, id, expected, async (tx, row, timezone) => {
      const selection = this.selection(selectionInput, row);
      const slots = await this.slots(tx, row);
      const touched: Slot[] = [];
      for (const slot of slots) {
        const minuteLocal = localMinutesAt(timezone, slot.intervalStart);
        if (!selects(selection, { channel: slot.channel, dateLocal: slot.dateLocal, minuteLocal }))
          continue;
        if (kind === 'RESET') {
          if (slot.source === 'MODEL' || slot.modelVolume === null || slot.modelAhtSec === null)
            continue;
          slot.volume = slot.modelVolume;
          slot.ahtSec = slot.modelAhtSec;
          slot.source = 'MODEL';
        } else {
          if (kind === 'SCALE') {
            if (volumePct !== undefined)
              slot.volume = Math.min(
                FORECAST_VOLUME_LIMIT,
                Math.round(slot.volume * (100 + volumePct)) / 100,
              );
            if (ahtPct !== undefined)
              slot.ahtSec = Math.min(86_400, Math.round((slot.ahtSec * (100 + ahtPct)) / 100));
          } else {
            if (volume !== undefined) slot.volume = volume;
            if (ahtSec !== undefined) slot.ahtSec = ahtSec;
          }
          slot.source = 'MANUAL';
        }
        touched.push(slot);
      }
      changed = touched.length;
      if (touched.length) {
        await this.writeSlots(tx, row, touched);
        await this.restaff(tx, row, slots);
      }
      return row;
    }).then((detail) => ({ ...detail, changed }));
  }

  /**
   * Step 4 of the wizard and after: READY ↔ IN_USE, and any status → ARCHIVED, which freezes the forecast.
   */
  setStatus(actor: WfmActor, forecastId: string, input: unknown): Promise<ForecastView> {
    const id = uuid(forecastId, 'forecastId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const status = body.status;
    if (status !== 'READY' && status !== 'IN_USE' && status !== 'ARCHIVED')
      throw new WfmError('INVALID_INPUT', 'status');
    return this.run(actor.tenantId, async (tx) => {
      const row = await this.forecast(tx, id);
      if (row.version !== expected) throw new WfmError('VERSION_CONFLICT');
      if (row.status === 'ARCHIVED') throw new WfmError('FORECAST_ARCHIVED', 'forecastId');
      if (status !== 'ARCHIVED' && row.status !== 'READY' && row.status !== 'IN_USE')
        throw new WfmError('FORECAST_STATUS', 'status');
      const updated = await tx.wfmForecast.updateMany({
        where: { id, version: expected },
        data: { status, version: { increment: 1 }, updatedAt: this.now() },
      });
      if (!updated.count) throw new WfmError('VERSION_CONFLICT');
      return forecastView(await tx.wfmForecast.findUniqueOrThrow({ where: { id } }));
    });
  }

  // ───────────────────────────── forecast internals ─────────────────────────────

  private async forecast(tx: Tx, id: string): Promise<ForecastRow> {
    const row = await tx.wfmForecast.findUnique({ where: { id } });
    if (!row) throw new WfmError('FORECAST_NOT_FOUND', 'forecastId');
    return row;
  }

  /** an edit of a forecast: version checked and bumped in the same transaction, archived ones refused */
  private edit(
    actor: WfmActor,
    id: string,
    expected: number,
    work: (tx: Tx, row: ForecastRow, timezone: string) => Promise<ForecastRow>,
  ): Promise<ForecastDetail> {
    return this.run(
      actor.tenantId,
      async (tx) => {
        const bumped = await tx.wfmForecast.updateMany({
          where: { id, version: expected, status: { not: 'ARCHIVED' } },
          data: { version: { increment: 1 }, updatedAt: this.now() },
        });
        if (!bumped.count) {
          const row = await tx.wfmForecast.findUnique({ where: { id }, select: { status: true } });
          if (!row) throw new WfmError('FORECAST_NOT_FOUND', 'forecastId');
          if (row.status === 'ARCHIVED') throw new WfmError('FORECAST_ARCHIVED', 'forecastId');
          throw new WfmError('VERSION_CONFLICT');
        }
        const row = await this.forecast(tx, id);
        const group = await this.group(tx, row.groupId);
        await work(tx, row, group.timezone);
        return this.detail(tx, await this.forecast(tx, id), group.timezone);
      },
      30_000,
    );
  }

  private selection(input: Record<string, unknown>, row: ForecastRow): BulkSelection {
    // a misspelled limit must not silently widen the edit to the whole day or period
    for (const key of Object.keys(input))
      if (!SELECTION_FIELDS.has(key)) throw new WfmError('INVALID_INPUT', 'selection');
    const channels =
      input.channels === undefined
        ? forecastView(row).channels
        : channelList(input.channels, 'selection.channels');
    for (const channel of channels)
      if (!row.channels.includes(channel))
        throw new WfmError('INVALID_INPUT', 'selection.channels');
    const start = fromDate(row.startDate);
    const end = fromDate(row.endDate);
    const fromDateValue =
      input.fromDate === undefined ? start : localDate(input.fromDate, 'selection.fromDate');
    const toDateValue =
      input.toDate === undefined ? end : localDate(input.toDate, 'selection.toDate');
    if (fromDateValue < start || toDateValue > end || toDateValue < fromDateValue)
      throw new WfmError('INVALID_INPUT', 'selection.toDate');
    const minute = (value: unknown, field: string, fallback: number) => {
      if (value === undefined) return fallback;
      if (value === '24:00') return 1440;
      if (!isLocalTime(value)) throw new WfmError('INVALID_INPUT', field);
      const minutes = minutesOfLocalTime(value);
      if (minutes % 15 !== 0) throw new WfmError('INVALID_INPUT', field);
      return minutes;
    };
    const fromMinute = minute(input.fromLocal, 'selection.fromLocal', 0);
    const toMinute = minute(input.toLocal, 'selection.toLocal', 1440);
    if (toMinute <= fromMinute) throw new WfmError('INVALID_INPUT', 'selection.toLocal');
    let weekdays: number[] = [];
    if (input.weekdays !== undefined) {
      if (!Array.isArray(input.weekdays) || input.weekdays.length > 7)
        throw new WfmError('INVALID_INPUT', 'selection.weekdays');
      weekdays = input.weekdays.map((value) => integer(value, 'selection.weekdays', 0, 6));
    }
    return {
      channels,
      fromDate: fromDateValue,
      toDate: toDateValue,
      fromMinute,
      toMinute,
      weekdays,
    };
  }

  /** runs the model and rewrites intervals and staffing; `kept` = intervals the planner typed or imported */
  private async runModel(
    tx: Tx,
    row: ForecastRow,
    timezone: string,
    kept: Map<string, Slot>,
  ): Promise<ForecastRow> {
    const startDate = fromDate(row.startDate);
    const today = localDateAt(timezone, this.now());
    // never today (it is still running) and never the forecast's own days
    const historyEndDate = addDays(startDate <= today ? startDate : today, -1);
    const historyStart = addDays(historyEndDate, -(row.historyWeeks * 7 - 1));
    const channels = forecastView(row).channels;
    const stats = await tx.wfmIntervalStat.findMany({
      where: {
        groupId: row.groupId,
        channel: { in: channels },
        intervalStart: {
          gte: wallClockToUtc(timezone, historyStart, 0),
          lt: wallClockToUtc(timezone, addDays(historyEndDate, 1), 0),
        },
        // a measured zero is an interval whose only call moved away: not a day with data
        NOT: { source: 'ACTUAL', offered: 0 },
      },
      select: {
        channel: true,
        intervalStart: true,
        offered: true,
        handled: true,
        ahtSec: true,
        acwSec: true,
      },
    });
    const history: HistoryInterval[] = stats.map((stat) => ({
      channel: stat.channel as WfmChannel,
      dateLocal: localDateAt(timezone, stat.intervalStart),
      minuteLocal: localMinutesAt(timezone, stat.intervalStart),
      offered: stat.offered,
      handled: stat.handled,
      // handle time = talk + after-call work (§6.1); measured rows carry ACW 0 until it is measured apart
      ahtSec: Math.min(AHT_LIMIT_SEC, stat.ahtSec + stat.acwSec),
    }));
    const specialDays = (
      await tx.wfmSpecialDay.findMany({
        where: {
          OR: [{ groupId: row.groupId }, { groupId: null }],
          dateLocal: { gte: toDate(historyStart), lte: row.endDate },
        },
      })
    )
      // a group's own entry wins over the tenant-wide one of the same day
      .sort((a, b) => (a.groupId === null ? 0 : 1) - (b.groupId === null ? 0 : 1))
      .map((day) => ({
        dateLocal: fromDate(day.dateLocal),
        volumeFactor: Number(day.volumeFactor),
        ahtFactor: Number(day.ahtFactor),
        excludeFromHistory: day.excludeFromHistory,
      }));
    const model = forecastModel({
      timeZone: timezone,
      startDate,
      weeks: row.weeks,
      channels,
      historyWeeks: row.historyWeeks,
      historyEndDate,
      history,
      specialDays: [...new Map(specialDays.map((day) => [day.dateLocal, day])).values()],
    });
    const slots: Slot[] = model.slots.map((slot) => {
      const previous = kept.get(slotKey(slot.channel, slot.intervalStart));
      return {
        ...slot,
        volume: previous?.volume ?? slot.volume,
        ahtSec: previous?.ahtSec ?? slot.ahtSec,
        source: previous?.source ?? 'MODEL',
        modelVolume: slot.volume,
        modelAhtSec: slot.ahtSec,
      };
    });
    await tx.wfmForecastInterval.deleteMany({ where: { forecastId: row.id } });
    for (let i = 0; i < slots.length; i += 5000) {
      await tx.wfmForecastInterval.createMany({
        data: slots.slice(i, i + 5000).map((slot) => ({
          tenantId: row.tenantId,
          forecastId: row.id,
          channel: slot.channel,
          intervalStart: slot.intervalStart,
          dateLocal: toDate(slot.dateLocal),
          volume: slot.volume,
          ahtSec: slot.ahtSec,
          source: slot.source,
          modelVolume: slot.modelVolume,
          modelAhtSec: slot.modelAhtSec,
        })),
      });
    }
    await this.restaff(tx, row, slots);
    return tx.wfmForecast.update({
      where: { id: row.id },
      data: {
        historyDays: model.historyDays,
        historyWeeksUsed: model.historyWeeksUsed,
        lastRunAt: this.now(),
      },
    });
  }

  private async slots(tx: Tx, row: ForecastRow): Promise<Slot[]> {
    const rows = await tx.wfmForecastInterval.findMany({
      where: { forecastId: row.id },
      orderBy: [{ channel: 'asc' }, { intervalStart: 'asc' }],
    });
    return rows.map((interval) => ({
      channel: interval.channel as WfmChannel,
      intervalStart: interval.intervalStart,
      dateLocal: fromDate(interval.dateLocal),
      volume: Number(interval.volume),
      ahtSec: interval.ahtSec,
      source: interval.source as ForecastIntervalSource,
      modelVolume: interval.modelVolume === null ? null : Number(interval.modelVolume),
      modelAhtSec: interval.modelAhtSec,
    }));
  }

  /** writes changed intervals back in one statement per 1000 */
  private async writeSlots(tx: Tx, row: ForecastRow, slots: readonly Slot[]): Promise<void> {
    for (let i = 0; i < slots.length; i += 1000) {
      const values = slots
        .slice(i, i + 1000)
        .map(
          (slot) =>
            Prisma.sql`(${slot.channel}, ${slot.intervalStart}, ${slot.volume}::numeric, ${slot.ahtSec}::int, ${slot.source})`,
        );
      await tx.$executeRaw`
        UPDATE wfm_forecast_intervals AS f SET volume = v.volume, aht_sec = v.aht_sec, source = v.source
        FROM (VALUES ${Prisma.join(values)}) AS v(channel, interval_start, volume, aht_sec, source)
        WHERE f.tenant_id = ${row.tenantId}::uuid AND f.forecast_id = ${row.id}::uuid
          AND f.channel = v.channel AND f.interval_start = v.interval_start::timestamptz`;
    }
  }

  /** recomputes every staffing row of the forecast from its intervals */
  private async restaff(tx: Tx, row: ForecastRow, slots: readonly Slot[]): Promise<void> {
    const targets = targetsOf(row);
    const byChannel = new Map<WfmChannel, Slot[]>();
    for (const slot of slots) {
      let list = byChannel.get(slot.channel);
      if (!list) byChannel.set(slot.channel, (list = []));
      list.push(slot);
    }
    const data: Prisma.WfmStaffingRequirementCreateManyInput[] = [];
    for (const [channel, list] of byChannel) {
      list.sort((a, b) => a.intervalStart.getTime() - b.intervalStart.getTime());
      const staffing = staffChannel(channel, list, targets);
      list.forEach((slot, index) => {
        const result = staffing[index]!;
        data.push({
          tenantId: row.tenantId,
          forecastId: row.id,
          channel,
          intervalStart: slot.intervalStart,
          workloadErlangs: result.workloadErlangs,
          onFloor: result.onFloor,
          scheduled: result.scheduled,
          expectedSlPct: result.expectedSlPct,
          expectedAsaSec: result.expectedAsaSec,
          occupancyPct: result.occupancyPct,
        });
      });
    }
    await tx.wfmStaffingRequirement.deleteMany({ where: { forecastId: row.id } });
    for (let i = 0; i < data.length; i += 5000)
      await tx.wfmStaffingRequirement.createMany({ data: data.slice(i, i + 5000) });
  }

  private async requirementRows(tx: Tx, forecastId: string): Promise<StaffingRequirementView[]> {
    const rows = await tx.wfmStaffingRequirement.findMany({
      where: { forecastId },
      orderBy: [{ channel: 'asc' }, { intervalStart: 'asc' }],
    });
    return rows.map((req) => ({
      channel: req.channel as WfmChannel,
      intervalStart: req.intervalStart.toISOString(),
      workloadErlangs: Number(req.workloadErlangs),
      onFloor: req.onFloor,
      scheduled: req.scheduled,
      expectedSlPct: req.expectedSlPct === null ? null : Number(req.expectedSlPct),
      expectedAsaSec: req.expectedAsaSec === null ? null : Number(req.expectedAsaSec),
      occupancyPct: req.occupancyPct === null ? null : Number(req.occupancyPct),
    }));
  }

  /** the forecast against what was measured on the days that have passed; never today, it is still running */
  private async accuracyOf(
    tx: Tx,
    row: ForecastRow,
    timezone: string,
    slots: readonly Slot[],
  ): Promise<{ passedEnd: string | null; channels: ForecastChannelAccuracy[] }> {
    const today = localDateAt(timezone, this.now());
    const startDate = fromDate(row.startDate);
    const passedEnd = fromDate(row.endDate) < today ? fromDate(row.endDate) : addDays(today, -1);
    if (passedEnd < startDate) return { passedEnd: null, channels: [] };
    const stats = await tx.wfmIntervalStat.findMany({
      where: {
        groupId: row.groupId,
        channel: { in: row.channels },
        intervalStart: {
          gte: wallClockToUtc(timezone, startDate, 0),
          lt: wallClockToUtc(timezone, addDays(passedEnd, 1), 0),
        },
      },
      select: {
        channel: true,
        intervalStart: true,
        offered: true,
        handled: true,
        ahtSec: true,
        acwSec: true,
      },
    });
    const measured = new Map(
      stats.map((stat) => [slotKey(stat.channel, stat.intervalStart), stat]),
    );
    const byChannel = new Map<WfmChannel, AccuracySlot[]>();
    for (const slot of slots) {
      if (slot.dateLocal > passedEnd) continue;
      const stat = measured.get(slotKey(slot.channel, slot.intervalStart));
      const list = byChannel.get(slot.channel) ?? [];
      byChannel.set(slot.channel, list);
      list.push({
        dateLocal: slot.dateLocal,
        minuteLocal: localMinutesAt(timezone, slot.intervalStart),
        volume: slot.volume,
        ahtSec: slot.ahtSec,
        // handle time as the model reads it: talk + after-call work
        ...(stat
          ? {
              actual: {
                offered: stat.offered,
                handled: stat.handled,
                ahtSec: Math.min(AHT_LIMIT_SEC, stat.ahtSec + stat.acwSec),
              },
            }
          : {}),
      });
    }
    return {
      passedEnd,
      channels: [...byChannel].map(([channel, list]) => ({
        channel,
        ...channelAccuracy(startDate, list),
      })),
    };
  }

  private async detail(tx: Tx, row: ForecastRow, timezone: string): Promise<ForecastDetail> {
    const slots = await this.slots(tx, row);
    const requirements = await this.requirementRows(tx, row.id);
    const { channels } = await this.accuracyOf(tx, row, timezone, slots);
    return {
      forecast: forecastView(row),
      timezone,
      intervals: slots.map((slot) => ({
        channel: slot.channel,
        intervalStart: slot.intervalStart.toISOString(),
        dateLocal: slot.dateLocal,
        minuteLocal: localMinutesAt(timezone, slot.intervalStart),
        volume: slot.volume,
        ahtSec: slot.ahtSec,
        source: slot.source,
        modelVolume: slot.modelVolume,
        modelAhtSec: slot.modelAhtSec,
      })),
      requirements,
      accuracy: {
        byDay: channels
          .flatMap(({ channel, days }) =>
            days.map(({ dateLocal, actual, forecast, wapePct }) => ({
              dateLocal,
              channel,
              actual,
              forecast,
              wapePct,
            })),
          )
          .sort((x, y) => x.dateLocal.localeCompare(y.dateLocal)),
        byChannel: channels
          .filter(({ total }) => total.measuredDays > 0)
          .map(({ channel, total }) => ({
            channel,
            actual: total.actual,
            forecast: total.forecast,
            wapePct: total.wapePct,
          })),
      },
    };
  }

  // ───────────────────────────── schedule staffing ─────────────────────────────

  /**
   * The staffing rows under a schedule (plan §8): per 15 minutes of the schedule's dates, the people that the
   * IN_USE forecasts of the site's active planning groups ask to schedule, against the people the schedule's
   * working copy plans (a draft is read as it stands, so the rows follow every edit), with the projected voice
   * SL. Where two IN_USE forecasts of one group cover the same date, the one changed last wins.
   * Round one leaves approved time off in the count (the schedule already flags those shifts as ON_TIME_OFF).
   */
  scheduleStaffing(actor: WfmActor, scheduleIdInput: string): Promise<ScheduleStaffingView> {
    const scheduleId = uuid(scheduleIdInput, 'scheduleId');
    return this.run(
      actor.tenantId,
      async (tx) => {
        const schedule = await tx.wfmSchedule.findUnique({ where: { id: scheduleId } });
        if (!schedule) throw new WfmError('SCHEDULE_NOT_FOUND', 'scheduleId');
        const site = await tx.site.findUnique({
          where: { id: schedule.siteId },
          select: { timezone: true },
        });
        const timezone = site?.timezone ?? 'UTC';
        const from = fromDate(schedule.periodStart);
        const to = fromDate(schedule.periodEnd);
        const windowStart = wallClockToUtc(timezone, from, 0);
        const windowEnd = wallClockToUtc(timezone, addDays(to, 1), 0);
        const groups = await tx.wfmPlanningGroup.findMany({
          where: { siteId: schedule.siteId, isActive: true },
          select: { id: true, name: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
        const forecasts = groups.length
          ? await tx.wfmForecast.findMany({
              where: {
                groupId: { in: groups.map((group) => group.id) },
                status: 'IN_USE',
                startDate: { lte: schedule.periodEnd },
                endDate: { gte: schedule.periodStart },
              },
              orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
            })
          : [];
        const ids = forecasts.map((forecast) => forecast.id);
        const [requirements, voice] = ids.length
          ? await Promise.all([
              tx.wfmStaffingRequirement.findMany({
                where: {
                  forecastId: { in: ids },
                  intervalStart: { gte: windowStart, lt: windowEnd },
                },
                select: {
                  forecastId: true,
                  channel: true,
                  intervalStart: true,
                  onFloor: true,
                  scheduled: true,
                },
              }),
              tx.wfmForecastInterval.findMany({
                where: {
                  forecastId: { in: ids },
                  channel: 'VOICE',
                  intervalStart: { gte: windowStart, lt: windowEnd },
                },
                select: { forecastId: true, intervalStart: true, volume: true, ahtSec: true },
              }),
            ])
          : [[], []];
        // per (group, channel, interval) the latest changed IN_USE forecast with a row there speaks;
        // channels of other forecasts of the group still count
        const owner = new Map<string, string>();
        const byForecast = new Map(forecasts.map((forecast) => [forecast.id, forecast]));
        const rank = new Map(ids.map((id, index) => [id, index]));
        const ownerKey = (forecastId: string, channel: string, at: number) =>
          `${byForecast.get(forecastId)!.groupId}|${channel}|${at}`;
        for (const row of requirements) {
          const key = ownerKey(row.forecastId, row.channel, row.intervalStart.getTime());
          const current = owner.get(key);
          if (current === undefined || rank.get(row.forecastId)! < rank.get(current)!)
            owner.set(key, row.forecastId);
        }
        const needs = new Map<number, Map<string, GroupIntervalNeed>>();
        const need = (forecastId: string, at: number) => {
          const forecast = byForecast.get(forecastId)!;
          let slot = needs.get(at);
          if (!slot) needs.set(at, (slot = new Map()));
          let entry = slot.get(forecast.groupId);
          if (!entry)
            slot.set(
              forecast.groupId,
              (entry = {
                scheduled: 0,
                onFloor: 0,
                voiceOnFloor: 0,
                voiceVolume: 0,
                voiceAhtSec: 0,
                slThresholdSec: forecast.slThresholdSec,
              }),
            );
          return entry;
        };
        for (const row of requirements) {
          const at = row.intervalStart.getTime();
          if (owner.get(ownerKey(row.forecastId, row.channel, at)) !== row.forecastId) continue;
          const entry = need(row.forecastId, at);
          entry.scheduled += row.scheduled;
          entry.onFloor += row.onFloor;
          if (row.channel === 'VOICE') {
            entry.voiceOnFloor += row.onFloor;
            entry.slThresholdSec = byForecast.get(row.forecastId)!.slThresholdSec;
          }
        }
        for (const row of voice) {
          const at = row.intervalStart.getTime();
          if (owner.get(ownerKey(row.forecastId, 'VOICE', at)) !== row.forecastId) continue;
          const entry = need(row.forecastId, at);
          entry.voiceVolume = Number(row.volume);
          entry.voiceAhtSec = row.ahtSec;
        }
        const used = new Set([...owner.values()]);
        const forecastGroups = new Set(
          forecasts.filter((forecast) => used.has(forecast.id)).map((forecast) => forecast.groupId),
        );
        const planned = plannedByInterval(
          await this.coverageShifts(tx, schedule, timezone, [...forecastGroups]),
        );
        const days: ScheduleStaffingDay[] = [];
        for (let date = from; date <= to; date = addDays(date, 1)) {
          let requiredSum = 0;
          let coveredSum = 0;
          let offered = 0;
          let withinSl = 0;
          let shortIntervals = 0;
          let requiredIntervals = 0;
          let requiredPeak = 0;
          let minNet: number | null = null;
          const intervals: ScheduleStaffingInterval[] = [];
          for (const start of intervalsOfDay(timezone, date)) {
            const at = start.getTime();
            const groupNeeds = [...(needs.get(at)?.values() ?? [])];
            const required = groupNeeds.reduce((sum, entry) => sum + entry.scheduled, 0);
            const people = planned.get(at) ?? 0;
            if (required > 0 || people > 0)
              intervals.push({
                intervalStart: start.toISOString(),
                minuteLocal: localMinutesAt(timezone, start),
                required,
                planned: people,
              });
            if (groupNeeds.length) minNet = Math.min(minNet ?? Infinity, people - required);
            if (required > 0) {
              requiredIntervals += 1;
              requiredSum += required;
              coveredSum += Math.min(required, people);
              requiredPeak = Math.max(requiredPeak, required);
              if (people < required) shortIntervals += 1;
            }
            const outcome = projectedVoice(people, groupNeeds);
            offered += outcome.offered;
            withinSl += outcome.withinSl;
          }
          days.push({
            dateLocal: date,
            requiredPeak,
            requiredIntervals,
            shortIntervals,
            coveragePct: requiredSum > 0 ? round2((coveredSum / requiredSum) * 100) : null,
            minNet,
            projectedSlPct: offered > 0 ? round2((withinSl / offered) * 100) : null,
            intervals,
          });
        }
        return {
          scheduleId,
          timezone,
          forecasts: forecasts
            .filter((forecast) => used.has(forecast.id))
            .map((forecast) => ({
              id: forecast.id,
              name: forecast.name,
              groupId: forecast.groupId,
            })),
          groupsWithoutForecast: groups.filter(
            (group) =>
              !forecasts.some((forecast) => forecast.groupId === group.id && used.has(forecast.id)),
          ),
          days,
        };
      },
      STAFFING_TIMEOUT_MS,
    );
  }

  /**
   * The schedule's working copy as coverage reads it (time outside a segment is WORK), plus the last day of the
   * site's other schedules so a night shift that runs into the first day counts. When some groups have a forecast,
   * only their PRIMARY members on the shift's day are counted, so people of a group without one do not cover it.
   */
  private async coverageShifts(
    tx: Tx,
    schedule: { id: string; siteId: string; periodStart: Date },
    timezone: string,
    groupIds: readonly string[],
  ): Promise<CoverageShift[]> {
    const dayBefore = toDate(addDays(fromDate(schedule.periodStart), -1));
    const neighbours = await tx.wfmSchedule.findMany({
      where: {
        siteId: schedule.siteId,
        id: { not: schedule.id },
        periodStart: { lte: dayBefore },
        periodEnd: { gte: dayBefore },
      },
      select: { id: true },
    });
    const select = {
      userId: true,
      dateLocal: true,
      startLocal: true,
      durationMin: true,
      segments: true,
    };
    const [own, before, activities, members] = await Promise.all([
      tx.wfmShiftAssignment.findMany({ where: { scheduleId: schedule.id }, select }),
      neighbours.length
        ? tx.wfmShiftAssignment.findMany({
            where: { scheduleId: { in: neighbours.map((row) => row.id) }, dateLocal: dayBefore },
            select,
          })
        : Promise.resolve([]),
      tx.wfmActivityType.findMany({ select: { code: true, category: true } }),
      groupIds.length
        ? tx.wfmPlanningGroupMember.findMany({
            where: { groupId: { in: [...groupIds] }, role: 'PRIMARY' },
            select: { userId: true, startDate: true, endDate: true },
          })
        : Promise.resolve(null),
    ]);
    const member = (userId: string, day: Date) =>
      members === null ||
      members.some(
        (row) =>
          row.userId === userId &&
          row.startDate.getTime() <= day.getTime() &&
          (row.endDate === null || row.endDate.getTime() >= day.getTime()),
      );
    const assignments = [...before, ...own].filter((row) => member(row.userId, row.dateLocal));
    const productive = new Set(
      activities.filter((activity) => activity.category === 'PRODUCTIVE').map((a) => a.code),
    );
    productive.add('WORK');
    return assignments.map((assignment) => {
      const dateLocal = fromDate(assignment.dateLocal);
      const startMin = minutesOfLocalTime(assignment.startLocal);
      const at = (offsetMin: number) =>
        wallClockToUtc(timezone, dateLocal, startMin + offsetMin).getTime();
      const segments = Array.isArray(assignment.segments)
        ? (assignment.segments as unknown as ShiftSegment[])
        : [];
      return {
        startMs: at(0),
        endMs: at(assignment.durationMin),
        away: segments
          .filter((segment) => !productive.has(segment.activity))
          .map((segment) => ({
            startMs: at(segment.offsetMin),
            endMs: at(segment.offsetMin + segment.durationMin),
          })),
      };
    });
  }

  // ───────────────────────────── rollup (WFM service) ─────────────────────────────

  /** Rolls the work of every active tenant's planning-group queues up into interval statistics */
  async rollupAll(
    log: (event: Record<string, unknown>) => void = () => undefined,
  ): Promise<{ tenants: number; groups: number; rows: number; failed: number }> {
    const tenants = await this.database.$queryRaw<{ id: string }[]>`
      SELECT id FROM tenants WHERE lifecycle_status = 'ACTIVE' ORDER BY id`;
    let groups = 0;
    let rows = 0;
    let failed = 0;
    for (const tenant of tenants) {
      try {
        const result = await this.rollupTenant(tenant.id);
        groups += result.groups;
        rows += result.rows;
      } catch (error) {
        failed += 1;
        const code = (error as { code?: unknown } | null)?.code;
        log({
          event: 'wfm.forecast.rollup_tenant_failed',
          tenantId: tenant.id,
          error: error instanceof Error ? error.name : 'Unknown',
          ...(typeof code === 'string' ? { code } : {}),
        });
      }
    }
    return { tenants: tenants.length, groups, rows, failed };
  }

  /**
   * One tenant: for each group with queues, the closed 15-minute intervals of the last 8 days (an email queued on
   * Friday may be answered the next week; SLA goes up to 168 hours), or of the last 13 weeks when a queue of the
   * group has never been rolled up (a new group, or queues changed: `setQueues` rewrites the rows). Inbound work
   * only, bucketed by when it was queued; AHT = answered to ended (ACW is not measured separately yet). An
   * interval with no work writes no row: inside a day with work it reads as 0. Each group and each week of a
   * backfill is its own transaction, so a large first backfill makes progress instead of timing out whole.
   * `rolled_up_at` becomes the start of the round: intervals that ended before it are measured.
   */
  async rollupTenant(tenantId: string): Promise<{ groups: number; rows: number }> {
    const now = this.now();
    const to = Math.floor(now.getTime() / INTERVAL_MS) * INTERVAL_MS;
    const groups = await this.run(
      tenantId,
      (tx) => tx.$queryRaw<{ group_id: string; backfill: boolean; queue_ids: string[] }[]>`
        SELECT gq.group_id, bool_or(gq.rolled_up_at IS NULL) AS backfill,
          array_agg(gq.queue_id::text) AS queue_ids
        FROM wfm_planning_group_queues gq
        WHERE gq.tenant_id = ${tenantId}::uuid
        GROUP BY gq.group_id
        ORDER BY gq.group_id`,
    );
    let rows = 0;
    for (const group of groups) {
      const from = to - (group.backfill ? ROLLUP_BACKFILL_MS : ROLLUP_REREAD_MS);
      for (let chunk = from; chunk < to; chunk += ROLLUP_CHUNK_MS) {
        const chunkEnd = Math.min(to, chunk + ROLLUP_CHUNK_MS);
        rows += await this.run(
          tenantId,
          async (tx) => {
            await this.clearMovedWork(tx, tenantId, group.group_id, chunk, chunkEnd);
            return this.rollupWindow(tx, tenantId, group.group_id, chunk, chunkEnd);
          },
          60_000,
        );
      }
      // every round, so a reader knows how far the numbers go (#1278); a queue that joined during this round
      // stays null and is backfilled by the next one
      await this.run(
        tenantId,
        (tx) => tx.$executeRaw`
          UPDATE wfm_planning_group_queues SET rolled_up_at = ${now}
          WHERE tenant_id = ${tenantId}::uuid AND group_id = ${group.group_id}::uuid
            AND queue_id = ANY(${group.queue_ids}::uuid[])
            AND (rolled_up_at IS NOT NULL OR ${group.backfill})`,
      );
    }
    return { groups: groups.length, rows };
  }

  /**
   * A waiting call that moves to another queue takes its queue time along (AM2.1). When it was the only work of an
   * interval that was already rolled up, nothing would overwrite that row and the call would count twice. A call
   * moves once, within the longest wait of a queue (180 seconds), so only a move soon after the interval counts.
   */
  private clearMovedWork(
    tx: Tx,
    tenantId: string,
    groupId: string,
    fromMs: number,
    toMs: number,
  ): Promise<number> {
    return tx.$executeRaw`
      UPDATE wfm_interval_stats s SET offered = 0, handled = 0, abandoned = 0, answered_in_sl = 0, aht_sec = 0,
        acw_sec = 0, updated_at = clock_timestamp()
      WHERE s.tenant_id = ${tenantId}::uuid AND s.group_id = ${groupId}::uuid AND s.source = 'ACTUAL'
        AND s.channel = 'VOICE' AND s.offered > 0
        AND s.interval_start >= ${new Date(fromMs)} AND s.interval_start < ${new Date(toMs)}
        AND EXISTS (
          SELECT 1 FROM interactions i
          JOIN voice_managed_calls c ON c.tenant_id = i.tenant_id AND c.interaction_id = i.id
          JOIN wfm_planning_group_queues gq ON gq.tenant_id = c.tenant_id AND gq.queue_id = c.overflow_from_queue_id
            AND gq.group_id = s.group_id
          WHERE i.tenant_id = s.tenant_id
            AND i.queued_at >= s.interval_start AT TIME ZONE 'UTC'
            AND i.queued_at < (s.interval_start + interval '20 minutes') AT TIME ZONE 'UTC')
        AND NOT EXISTS (
          SELECT 1 FROM interactions i
          JOIN wfm_planning_group_queues gq ON gq.tenant_id = i.tenant_id AND gq.queue_id = i.queue_id
            AND gq.group_id = s.group_id
          WHERE i.tenant_id = s.tenant_id AND i.direction = 'INBOUND' AND i.channel = 'VOICE'
            AND i.queued_at >= s.interval_start AT TIME ZONE 'UTC'
            AND i.queued_at < (s.interval_start + interval '15 minutes') AT TIME ZONE 'UTC'
            AND NOT EXISTS (SELECT 1 FROM voice_managed_calls c WHERE c.tenant_id = i.tenant_id
              AND c.interaction_id = i.id AND c.terminal_reason = 'QUEUE_CLOSED')
            AND NOT EXISTS (SELECT 1 FROM voice_transfers t WHERE t.tenant_id = i.tenant_id
              AND t.new_interaction_id = i.id AND t.kind = 'CONSULT' AND t.status = 'COMPLETED'))`;
  }

  /**
   * Calls refused because their queue was closed are not work of the queue: no Agent could have taken them. Nor is a
   * call an Agent handed straight to another Agent (#1267, CONSULT): it never waited in a queue. One sent to a queue is.
   */
  private rollupWindow(
    tx: Tx,
    tenantId: string,
    groupId: string,
    fromMs: number,
    toMs: number,
  ): Promise<number> {
    return tx.$executeRaw`
      INSERT INTO wfm_interval_stats (tenant_id, group_id, channel, interval_start, offered, handled,
        abandoned, answered_in_sl, aht_sec, acw_sec, source, import_id)
      SELECT ${tenantId}::uuid, ${groupId}::uuid, i.channel::text,
        to_timestamp(floor(extract(epoch FROM i.queued_at) / 900) * 900) AS interval_start,
        count(*)::int,
        count(*) FILTER (WHERE i.answered_at IS NOT NULL)::int,
        count(*) FILTER (WHERE i.answered_at IS NULL AND i.state IN ('ABANDONED', 'COMPLETED'))::int,
        count(*) FILTER (
          WHERE i.answered_at IS NOT NULL
            AND i.answered_at - i.queued_at <= make_interval(secs => q.sla_threshold_sec))::int,
        LEAST(86400, COALESCE(round(avg(extract(epoch FROM (i.ended_at - i.answered_at)))
          FILTER (WHERE i.answered_at IS NOT NULL AND i.ended_at IS NOT NULL AND i.ended_at >= i.answered_at)), 0))::int,
        0, 'ACTUAL', NULL
      FROM interactions i
      JOIN wfm_planning_group_queues gq
        ON gq.tenant_id = i.tenant_id AND gq.queue_id = i.queue_id AND gq.group_id = ${groupId}::uuid
      JOIN queues q ON q.tenant_id = i.tenant_id AND q.id = i.queue_id
      WHERE i.tenant_id = ${tenantId}::uuid AND i.direction = 'INBOUND'
        AND i.queued_at >= ${new Date(fromMs)} AND i.queued_at < ${new Date(toMs)}
        AND NOT EXISTS (SELECT 1 FROM voice_managed_calls c WHERE c.tenant_id = i.tenant_id
          AND c.interaction_id = i.id AND c.terminal_reason = 'QUEUE_CLOSED')
        AND NOT EXISTS (SELECT 1 FROM voice_transfers t WHERE t.tenant_id = i.tenant_id
          AND t.new_interaction_id = i.id AND t.kind = 'CONSULT' AND t.status = 'COMPLETED')
      GROUP BY i.channel, 4
      ON CONFLICT (tenant_id, group_id, channel, interval_start) DO UPDATE SET
        offered = EXCLUDED.offered, handled = EXCLUDED.handled, abandoned = EXCLUDED.abandoned,
        answered_in_sl = EXCLUDED.answered_in_sl, aht_sec = EXCLUDED.aht_sec, acw_sec = EXCLUDED.acw_sec,
        source = 'ACTUAL', import_id = NULL, updated_at = clock_timestamp()`;
  }
}
