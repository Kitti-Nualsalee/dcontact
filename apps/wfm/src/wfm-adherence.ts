/**
 * #1080 — daily adherence, round two of W2. `compute` runs in the WFM service process (`main.ts`, ADR-008 item 1):
 * it reads finished published shifts and the agents' state logs, and rewrites one row per agent, site and
 * site-local date with the exceptions of that day. Rewriting is idempotent, so a recomputed day (a late state log,
 * a schedule published again) simply replaces what was there. The API only reads the rows and the settings.
 *
 * Who sees whose numbers follows time off: everyone their own, the Supervisor their current team, an Admin
 * everyone — checked in the database on every call.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  DEFAULT_ADHERENCE_SETTINGS,
  percent,
  shiftAdherence,
  type AdherenceSettings,
  type AgentState,
  type StateSpan,
} from './wfm-adherence-rules.js';
import { BUILT_IN_ACTIVITY_TYPES } from './wfm-rules.js';
import { addDays, isLocalDate } from './wfm-time.js';
import { spanInstants } from './wfm-time-off-rules.js';
import { WfmError, fromDate, record, toDate, version, type WfmActor } from './wfm-scheduling.js';

type Tx = Prisma.TransactionClient;

/** finished shifts are (re)computed this far back on every round */
export const ADHERENCE_LOOKBACK_DAYS = 7;
export const ADHERENCE_RANGE_MAX_DAYS = 31;

export interface AdherenceDay {
  userId: string;
  userName: string;
  siteId: string;
  siteName: string;
  dateLocal: string;
  scheduledSec: number;
  adherentSec: number;
  workedSec: number;
  adherencePct: number | null;
  conformancePct: number | null;
  exceptions: {
    id: string;
    startUtc: string;
    endUtc: string;
    expectedActivity: string;
    actualState: string | null;
    /** #1202 OPEN, EXCUSED or CONFIRMED; an EXCUSED stretch is already outside the numbers above */
    status: string;
    reason: string | null;
  }[];
}

/** #1202 when the board alerts, and the colour thresholds every screen shows next to the number */
export interface BoardSettings {
  alertSec: number;
  goodPct: number;
  fairPct: number;
  dailyTargetPct: number;
}

export const DEFAULT_BOARD_SETTINGS: BoardSettings = {
  alertSec: 600,
  goodPct: 90,
  fairPct: 80,
  dailyTargetPct: 90,
};

export interface AdherenceSettingsView extends AdherenceSettings, BoardSettings {
  version: number | null;
  reasonMap: { reasonCode: string; activityCode: string }[];
}

export class WfmAdherence {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(tenantId: string, work: (tx: Tx) => Promise<T>, timeout = 30_000): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work, { timeout });
  }

  // ───────────────────────────── computing (WFM service) ─────────────────────────────

  /** Every active tenant, one transaction each; returns how many day rows were written. */
  async computeAll(
    log: (event: Record<string, unknown>) => void = () => undefined,
  ): Promise<{ tenants: number; days: number; failed: number }> {
    const tenants = await this.database.$queryRaw<{ id: string }[]>`
      SELECT id FROM tenants WHERE lifecycle_status = 'ACTIVE' ORDER BY id`;
    let days = 0;
    let failed = 0;
    // one tenant failing (timeout, deadlock) must not stop the others
    for (const tenant of tenants) {
      try {
        days += await this.computeTenant(tenant.id);
      } catch (error) {
        failed += 1;
        const code = (error as { code?: unknown } | null)?.code;
        log({
          event: 'wfm.adherence.tenant_failed',
          tenantId: tenant.id,
          error: error instanceof Error ? error.name : 'Unknown',
          ...(typeof code === 'string' ? { code } : {}),
        });
      }
    }
    return { tenants: tenants.length, days, failed };
  }

  /** Recomputes the days of every shift that ended in the look-back window. */
  computeTenant(tenantId: string): Promise<number> {
    const now = this.now();
    const since = new Date(now.getTime() - ADHERENCE_LOOKBACK_DAYS * 24 * 60 * 60_000);
    return this.run(tenantId, async (tx) => {
      const instances = await tx.wfmShiftInstance.findMany({
        where: { endUtc: { gt: since, lte: now } },
        orderBy: [{ userId: 'asc' }, { startUtc: 'asc' }],
      });
      const settings = await this.settingsOf(tx);
      const reasonMap = new Map(
        (await tx.wfmStateActivityMap.findMany()).map((row) => [row.reasonCode, row.activityCode]),
      );
      const segments = await tx.wfmShiftSegment.findMany({
        where: { instanceId: { in: instances.map((instance) => instance.id) } },
      });
      const userIds = [...new Set(instances.map((instance) => instance.userId))];
      // the earliest a state could matter: three hours before the first shift (none: the window start)
      const earliest =
        (instances.length
          ? Math.min(...instances.map((item) => item.startUtc.getTime()))
          : since.getTime()) -
        3 * 60 * 60_000;
      const logs = await tx.agentStateLog.findMany({
        where: {
          userId: { in: userIds },
          startedAt: { lte: now },
          OR: [{ endedAt: null }, { endedAt: { gt: new Date(earliest) } }],
        },
        orderBy: [{ userId: 'asc' }, { startedAt: 'asc' }],
      });
      const statesOf = new Map<string, StateSpan[]>();
      for (const log of logs) {
        const list = statesOf.get(log.userId) ?? [];
        list.push({
          state: log.state as AgentState,
          reasonCode: log.reasonCode ?? log.reason ?? null,
          startMs: log.startedAt.getTime(),
          endMs: (log.endedAt ?? now).getTime(),
        });
        statesOf.set(log.userId, list);
      }

      // #1080 approved time off is a gap, not an absence (§10)
      const leave = await tx.wfmTimeOffRequest.findMany({
        where: {
          userId: { in: userIds },
          status: 'APPROVED',
          endDate: { gte: toDate(addDays(fromDate(since), -1)) },
          startDate: { lte: toDate(addDays(fromDate(now), 1)) },
        },
      });
      const siteZones = new Map(
        (
          await tx.site.findMany({
            where: { id: { in: [...new Set(instances.map((item) => item.siteId))] } },
            select: { id: true, timezone: true },
          })
        ).map((site) => [site.id, site.timezone]),
      );
      // #1202 what a Supervisor already decided about these days: an EXCUSED stretch is a gap like leave
      const existing = await tx.wfmAdherenceException.findMany({
        where: { userId: { in: userIds }, endUtc: { gt: since } },
      });

      const days = new Map<
        string,
        {
          userId: string;
          siteId: string;
          dateLocal: string;
          scheduledSec: number;
          adherentSec: number;
          workedSec: number;
          exceptions: {
            startMs: number;
            endMs: number;
            expectedActivity: string;
            actualState: string | null;
          }[];
        }
      >();
      for (const instance of instances) {
        const result = shiftAdherence({
          startMs: instance.startUtc.getTime(),
          endMs: instance.endUtc.getTime(),
          segments: segments
            .filter((segment) => segment.instanceId === instance.id)
            .map((segment) => ({
              activity: segment.activityCode,
              startMs: segment.startUtc.getTime(),
              endMs: segment.endUtc.getTime(),
            })),
          states: statesOf.get(instance.userId) ?? [],
          reasonMap,
          settings,
          excluded: [
            ...leave
              .filter((row) => row.userId === instance.userId)
              .map((row) =>
                spanInstants(
                  {
                    startDate: fromDate(row.startDate),
                    endDate: fromDate(row.endDate),
                    startLocal: row.startLocal,
                    endLocal: row.endLocal,
                  },
                  siteZones.get(instance.siteId) ?? 'UTC',
                ),
              ),
            ...existing
              .filter((row) => row.userId === instance.userId && row.status === 'EXCUSED')
              .map((row) => ({ startMs: row.startUtc.getTime(), endMs: row.endUtc.getTime() })),
          ],
        });
        const dateLocal = fromDate(instance.dateLocal);
        const key = `${instance.userId}|${instance.siteId}|${dateLocal}`;
        const day = days.get(key) ?? {
          userId: instance.userId,
          siteId: instance.siteId,
          dateLocal,
          scheduledSec: 0,
          adherentSec: 0,
          workedSec: 0,
          exceptions: [],
        };
        day.scheduledSec += result.scheduledSec;
        day.adherentSec += result.adherentSec;
        day.workedSec += result.workedSec;
        day.exceptions.push(...result.exceptions);
        days.set(key, day);
      }
      for (const day of days.values()) {
        const where = {
          tenantId_userId_siteId_dateLocal: {
            tenantId,
            userId: day.userId,
            siteId: day.siteId,
            dateLocal: toDate(day.dateLocal),
          },
        };
        const values = {
          scheduledSec: day.scheduledSec,
          adherentSec: day.adherentSec,
          workedSec: day.workedSec,
          exceptionCount: day.exceptions.length,
          computedAt: now,
        };
        await tx.wfmAdherenceDaily.upsert({
          where,
          create: { ...where.tenantId_userId_siteId_dateLocal, ...values },
          update: values,
        });
        // #1202 a stretch keeps its decision when it is found again (by where it starts); an EXCUSED one is
        // kept whatever happens, a computed one that is no longer there goes
        const known = existing.filter(
          (row) =>
            row.userId === day.userId &&
            row.siteId === day.siteId &&
            fromDate(row.dateLocal) === day.dateLocal,
        );
        const fresh = new Set<number>();
        for (const item of day.exceptions) {
          fresh.add(item.startMs);
          // the key is (user, start): a shift moved to another site keeps the row, which follows the shift
          const found = existing.find(
            (row) => row.userId === day.userId && row.startUtc.getTime() === item.startMs,
          );
          const shape = {
            siteId: day.siteId,
            dateLocal: toDate(day.dateLocal),
            endUtc: new Date(item.endMs),
            expectedActivity: item.expectedActivity,
            actualState: item.actualState,
          };
          if (found)
            await tx.wfmAdherenceException.update({ where: { id: found.id }, data: shape });
          else
            await tx.wfmAdherenceException.create({
              data: {
                id: randomUUID(),
                tenantId,
                userId: day.userId,
                startUtc: new Date(item.startMs),
                ...shape,
              },
            });
        }
        const gone = known
          .filter((row) => row.status !== 'EXCUSED' && !fresh.has(row.startUtc.getTime()))
          .map((row) => row.id);
        if (gone.length) await tx.wfmAdherenceException.deleteMany({ where: { id: { in: gone } } });
      }
      // days fully inside the window whose shifts were taken away or moved by a later publish
      const cutoff = toDate(addDays(fromDate(since), 2));
      const stale = (
        await tx.wfmAdherenceDaily.findMany({
          where: { dateLocal: { gte: cutoff } },
          select: { userId: true, siteId: true, dateLocal: true },
        })
      ).filter((row) => !days.has(`${row.userId}|${row.siteId}|${fromDate(row.dateLocal)}`));
      for (const row of stale) {
        await tx.wfmAdherenceDaily.deleteMany({
          where: { userId: row.userId, siteId: row.siteId, dateLocal: row.dateLocal },
        });
        // #1202 the day's row used to cascade; computed stretches go with it, an excused one stays on record
        await tx.wfmAdherenceException.deleteMany({
          where: {
            userId: row.userId,
            siteId: row.siteId,
            dateLocal: row.dateLocal,
            status: { not: 'EXCUSED' },
          },
        });
      }
      return days.size;
    });
  }

  private async settingsOf(tx: Tx): Promise<AdherenceSettings> {
    const row = await tx.wfmAdherenceSettings.findFirst();
    return row
      ? { graceSec: row.graceSec, exceptionMinSec: row.exceptionMinSec }
      : DEFAULT_ADHERENCE_SETTINGS;
  }

  // ───────────────────────────── reading (API) ─────────────────────────────

  /** The caller's own days, the last four weeks. */
  myDays(actor: WfmActor): Promise<AdherenceDay[]> {
    const to = fromDate(this.now());
    return this.run(actor.tenantId, (tx) =>
      this.days(tx, { userIds: [actor.userId], from: addDays(to, -27), to }),
    );
  }

  /** The days of the people the caller may see: a Supervisor their current team, an Admin everyone. */
  async teamDays(
    actor: WfmActor,
    query: { from?: unknown; to?: unknown },
  ): Promise<AdherenceDay[]> {
    const to = query.to === undefined ? fromDate(this.now()) : this.date(query.to, 'to');
    const from = query.from === undefined ? addDays(to, -6) : this.date(query.from, 'from');
    if (from > to || addDays(from, ADHERENCE_RANGE_MAX_DAYS - 1) < to)
      throw new WfmError('INVALID_INPUT', 'from');
    return this.run(actor.tenantId, async (tx) => {
      const me = await tx.user.findUnique({
        where: { id: actor.userId },
        select: { role: true, isActive: true, teamId: true },
      });
      if (!me?.isActive) throw new WfmError('FORBIDDEN');
      let userIds: string[] | undefined;
      if (me.role === 'SUPERVISOR' && me.teamId)
        userIds = (
          await tx.user.findMany({ where: { teamId: me.teamId }, select: { id: true } })
        ).map((user) => user.id);
      else if (me.role !== 'ADMIN') throw new WfmError('FORBIDDEN');
      return this.days(tx, { userIds, from, to });
    });
  }

  private date(value: unknown, field: string): string {
    if (!isLocalDate(value)) throw new WfmError('INVALID_INPUT', field);
    return value;
  }

  private async days(
    tx: Tx,
    query: { userIds?: string[]; from: string; to: string },
  ): Promise<AdherenceDay[]> {
    const rows = await tx.wfmAdherenceDaily.findMany({
      where: {
        ...(query.userIds ? { userId: { in: query.userIds } } : {}),
        dateLocal: { gte: toDate(query.from), lte: toDate(query.to) },
      },
      orderBy: [{ dateLocal: 'desc' }, { userId: 'asc' }],
      take: 2000,
    });
    if (!rows.length) return [];
    const users = new Map(
      (
        await tx.user.findMany({
          where: { id: { in: [...new Set(rows.map((row) => row.userId))] } },
          select: { id: true, displayName: true },
        })
      ).map((user) => [user.id, user.displayName]),
    );
    const sites = new Map(
      (
        await tx.site.findMany({
          where: { id: { in: [...new Set(rows.map((row) => row.siteId))] } },
          select: { id: true, name: true },
        })
      ).map((site) => [site.id, site.name]),
    );
    const exceptions = await tx.wfmAdherenceException.findMany({
      where: {
        userId: { in: [...new Set(rows.map((row) => row.userId))] },
        dateLocal: { gte: toDate(query.from), lte: toDate(query.to) },
      },
      orderBy: { startUtc: 'asc' },
    });
    return rows.map((row) => {
      const dateLocal = fromDate(row.dateLocal);
      return {
        userId: row.userId,
        userName: users.get(row.userId) ?? '',
        siteId: row.siteId,
        siteName: sites.get(row.siteId) ?? '',
        dateLocal,
        scheduledSec: row.scheduledSec,
        adherentSec: row.adherentSec,
        workedSec: row.workedSec,
        adherencePct: percent(row.adherentSec, row.scheduledSec),
        conformancePct: percent(row.workedSec, row.scheduledSec),
        exceptions: exceptions
          .filter(
            (item) =>
              item.userId === row.userId &&
              item.siteId === row.siteId &&
              fromDate(item.dateLocal) === dateLocal,
          )
          .map((item) => ({
            id: item.id,
            startUtc: item.startUtc.toISOString(),
            endUtc: item.endUtc.toISOString(),
            expectedActivity: item.expectedActivity,
            actualState: item.actualState,
            status: item.status,
            reason: item.reason,
          })),
      };
    });
  }

  // ───────────────────────────── settings (Admin) ─────────────────────────────

  settings(actor: WfmActor): Promise<AdherenceSettingsView> {
    return this.run(actor.tenantId, async (tx) => {
      const row = await tx.wfmAdherenceSettings.findFirst();
      const map = await tx.wfmStateActivityMap.findMany({ orderBy: { reasonCode: 'asc' } });
      return {
        ...(row
          ? {
              graceSec: row.graceSec,
              exceptionMinSec: row.exceptionMinSec,
              alertSec: row.alertSec,
              goodPct: row.goodPct,
              fairPct: row.fairPct,
              dailyTargetPct: row.dailyTargetPct,
            }
          : { ...DEFAULT_ADHERENCE_SETTINGS, ...DEFAULT_BOARD_SETTINGS }),
        version: row?.version ?? null,
        reasonMap: map.map((item) => ({
          reasonCode: item.reasonCode,
          activityCode: item.activityCode,
        })),
      };
    });
  }

  /**
   * Replaces the settings and the whole reason map at once. `expectedVersion` is null for the first save; the
   * new numbers apply from the next computation round (the last seven days are recomputed by it).
   */
  async saveSettings(actor: WfmActor, input: unknown): Promise<AdherenceSettingsView> {
    const body = record(input);
    const whole = (value: unknown, field: string, min: number, max: number) => {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
        throw new WfmError('INVALID_INPUT', field);
      return value;
    };
    const graceSec = whole(body.graceSec, 'graceSec', 0, 3600);
    const exceptionMinSec = whole(body.exceptionMinSec, 'exceptionMinSec', 60, 14_400);
    // #1202 the board settings; a W2 client that does not send them keeps what is stored (merged below)
    const boardOf = (fallback: BoardSettings): BoardSettings => {
      const board = {
        alertSec: whole(body.alertSec ?? fallback.alertSec, 'alertSec', 60, 14_400),
        goodPct: whole(body.goodPct ?? fallback.goodPct, 'goodPct', 1, 100),
        fairPct: whole(body.fairPct ?? fallback.fairPct, 'fairPct', 0, 100),
        dailyTargetPct: whole(
          body.dailyTargetPct ?? fallback.dailyTargetPct,
          'dailyTargetPct',
          1,
          100,
        ),
      };
      if (board.fairPct >= board.goodPct) throw new WfmError('INVALID_INPUT', 'fairPct');
      return board;
    };
    const expected = body.expectedVersion === null ? null : version(body.expectedVersion);
    if (!Array.isArray(body.reasonMap) || body.reasonMap.length > 100)
      throw new WfmError('INVALID_INPUT', 'reasonMap');
    const seen = new Set<string>();
    const reasonMap = body.reasonMap.map((raw, index) => {
      const item = record(raw);
      if (
        typeof item.reasonCode !== 'string' ||
        !item.reasonCode.trim() ||
        item.reasonCode.length > 64 ||
        seen.has(item.reasonCode)
      )
        throw new WfmError('INVALID_INPUT', `reasonMap.${index}.reasonCode`);
      seen.add(item.reasonCode);
      if (typeof item.activityCode !== 'string')
        throw new WfmError('INVALID_INPUT', `reasonMap.${index}.activityCode`);
      return { reasonCode: item.reasonCode, activityCode: item.activityCode };
    });
    await this.run(actor.tenantId, async (tx) => {
      const known = new Set([
        ...BUILT_IN_ACTIVITY_TYPES.map((type) => type.code),
        ...(await tx.wfmActivityType.findMany({ select: { code: true } })).map((row) => row.code),
      ]);
      reasonMap.forEach((item, index) => {
        if (!known.has(item.activityCode) || item.activityCode === 'WORK')
          throw new WfmError('INVALID_INPUT', `reasonMap.${index}.activityCode`);
      });
      const current = await tx.wfmAdherenceSettings.findFirst();
      const board = boardOf(current ?? DEFAULT_BOARD_SETTINGS);
      if (expected === null) {
        if (current) throw new WfmError('VERSION_CONFLICT');
        await tx.wfmAdherenceSettings.create({
          data: { tenantId: actor.tenantId, graceSec, exceptionMinSec, ...board },
        });
      } else {
        const changed = await tx.wfmAdherenceSettings.updateMany({
          where: { version: expected },
          data: {
            graceSec,
            exceptionMinSec,
            ...board,
            version: { increment: 1 },
            updatedAt: this.now(),
          },
        });
        if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
      }
      await tx.wfmStateActivityMap.deleteMany({});
      if (reasonMap.length)
        await tx.wfmStateActivityMap.createMany({
          data: reasonMap.map((item) => ({ id: randomUUID(), tenantId: actor.tenantId, ...item })),
        });
    });
    return this.settings(actor);
  }
}
