/**
 * #1202 — the live adherence board (RTA, plan §6.4). The WFM service process ticks every few seconds: for
 * every agent with a shift today or signed in right now it compares the agent's state log with the published
 * schedule and rewrites one row of `wfm_rta_state`; a stretch out of adherence that passes `alert_sec` gets one
 * alert (the unique key makes "once" true). Live state lives in Postgres, not Redis (ADR-008 appendix).
 *
 * Reading follows W2: a Supervisor their current team, an Admin or a `wfm_planner` everyone, checked in the
 * database on every call. Exceptions are decided here too: an EXCUSED stretch stops being "out" on the board
 * on the next tick and in the daily numbers on the next computation round.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  DEFAULT_ADHERENCE_SETTINGS,
  percent,
  type AdherenceSettings,
  type AgentState,
  type StateSpan,
} from './wfm-adherence-rules.js';
import { liveRow, type LiveShift } from './wfm-rta-rules.js';
import { addDays, isLocalDate, localDateAt } from './wfm-time.js';
import { spanInstants } from './wfm-time-off-rules.js';
import {
  WFM_PLANNER_ROLE,
  WfmError,
  fromDate,
  record,
  toDate,
  uniqueViolation,
  uuid,
  type WfmActor,
} from './wfm-scheduling.js';

type Tx = Prisma.TransactionClient;

/** shifts that ended or start within this many hours of now belong on the board */
const WINDOW_MS = 26 * 60 * 60_000;
/** states this long before the first shift matter for grace and conformance */
const STATE_LEAD_MS = 3 * 60 * 60_000;
export const RTA_BOARD_MAX = 2000;
export const RTA_ALERTS_MAX = 200;
export const RTA_EXCEPTIONS_MAX = 500;
export const RTA_EXCEPTION_MAX_MS = 24 * 60 * 60_000;
export const DEFAULT_ALERT_SEC = 600;
const HEAVY = { timeout: 30_000 };

export type ExceptionStatus = 'OPEN' | 'EXCUSED' | 'CONFIRMED';

export interface BoardRow {
  userId: string;
  userName: string;
  teamId: string | null;
  state: AgentState | null;
  stateSince: string | null;
  reasonCode: string | null;
  scheduledActivity: string | null;
  shift: { startUtc: string; endUtc: string; siteId: string; dateLocal: string } | null;
  inAdherence: boolean;
  outSince: string | null;
  outSec: number;
  scheduledSecToday: number;
  adherentSecToday: number;
  adherencePctToday: number | null;
  computedAt: string;
}

export interface BoardView {
  rows: BoardRow[];
  summary: {
    total: number;
    inAdherence: number;
    outOfAdherence: number;
    /** signed in with no shift covering now */
    offSchedule: number;
    byActivity: Record<string, number>;
    byState: Record<string, number>;
    openAlerts: number;
  };
  settings: { alertSec: number; goodPct: number; fairPct: number; graceSec: number };
  /** the newest row; null when the service has not ticked yet */
  computedAt: string | null;
  serverTime: string;
}

export interface TimelineView {
  userId: string;
  userName: string;
  dateLocal: string;
  timezone: string | null;
  shifts: {
    instanceId: string;
    startUtc: string;
    endUtc: string;
    templateCode: string;
    segments: { activity: string; startUtc: string; endUtc: string }[];
  }[];
  states: {
    state: AgentState;
    reasonCode: string | null;
    startUtc: string;
    endUtc: string | null;
  }[];
  exceptions: ExceptionView[];
}

export interface AlertView {
  id: string;
  userId: string;
  userName: string;
  outSince: string;
  alertedAt: string;
  expectedActivity: string;
  actualState: string | null;
  acknowledgedByUserId: string | null;
  acknowledgedByName: string | null;
  acknowledgedAt: string | null;
}

export interface ExceptionView {
  id: string;
  userId: string;
  userName: string;
  siteId: string;
  dateLocal: string;
  startUtc: string;
  endUtc: string;
  expectedActivity: string;
  actualState: string | null;
  status: ExceptionStatus;
  source: 'COMPUTED' | 'MANUAL';
  reason: string | null;
  decidedByUserId: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
}

interface Scope {
  /** undefined = everyone */
  teamId?: string;
}

export class WfmRta {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(tenantId: string, work: (tx: Tx) => Promise<T>, options?: { timeout?: number }) {
    return withTenantDatabaseTransaction(this.database, tenantId, work, options);
  }

  // ───────────────────────────── ticking (WFM service) ─────────────────────────────

  async tickAll(
    log: (event: Record<string, unknown>) => void = () => undefined,
  ): Promise<{ tenants: number; rows: number; alerts: number; failed: number }> {
    const tenants = await this.database.$queryRaw<{ id: string }[]>`
      SELECT id FROM tenants WHERE lifecycle_status = 'ACTIVE' ORDER BY id`;
    let rows = 0;
    let alerts = 0;
    let failed = 0;
    for (const tenant of tenants) {
      try {
        const result = await this.tickTenant(tenant.id);
        rows += result.rows;
        alerts += result.alerts;
      } catch (error) {
        failed += 1;
        const code = (error as { code?: unknown } | null)?.code;
        log({
          event: 'wfm.rta.tenant_failed',
          tenantId: tenant.id,
          error: error instanceof Error ? error.name : 'Unknown',
          ...(typeof code === 'string' ? { code } : {}),
        });
      }
    }
    return { tenants: tenants.length, rows, alerts, failed };
  }

  /** Rewrites the live rows of one tenant and raises the alerts that are due. */
  tickTenant(tenantId: string): Promise<{ rows: number; alerts: number }> {
    const now = this.now();
    const nowMs = now.getTime();
    return this.run(
      tenantId,
      async (tx) => {
        const settings = await this.settingsOf(tx);
        const reasonMap = new Map(
          (await tx.wfmStateActivityMap.findMany()).map((row) => [
            row.reasonCode,
            row.activityCode,
          ]),
        );
        const instances = await tx.wfmShiftInstance.findMany({
          where: {
            endUtc: { gt: new Date(nowMs - WINDOW_MS) },
            startUtc: { lt: new Date(nowMs + WINDOW_MS) },
          },
        });
        const sites = new Map(
          (
            await tx.site.findMany({
              where: { id: { in: [...new Set(instances.map((item) => item.siteId))] } },
              select: { id: true, timezone: true },
            })
          ).map((site) => [site.id, site.timezone]),
        );
        // today's shifts of a site are those dated today there, plus a night shift still running
        const today = instances.filter((item) => {
          const zone = sites.get(item.siteId) ?? 'UTC';
          return (
            fromDate(item.dateLocal) === localDateAt(zone, now) ||
            (item.startUtc.getTime() <= nowMs && nowMs < item.endUtc.getTime())
          );
        });
        const signedIn = await tx.agentStateLog.findMany({
          where: { endedAt: null, state: { not: 'OFFLINE' } },
          select: { userId: true },
        });
        const candidates = [
          ...new Set([...today.map((item) => item.userId), ...signedIn.map((item) => item.userId)]),
        ];
        const people = await tx.user.findMany({
          where: { id: { in: candidates }, isActive: true, role: { in: ['AGENT', 'SUPERVISOR'] } },
          select: { id: true },
        });
        const userIds = people.map((person) => person.id);
        if (userIds.length) {
          const earliest = Math.min(
            nowMs - WINDOW_MS,
            ...today.map((item) => item.startUtc.getTime() - STATE_LEAD_MS),
          );
          const logs = await tx.agentStateLog.findMany({
            where: {
              userId: { in: userIds },
              startedAt: { lte: now },
              OR: [{ endedAt: null }, { endedAt: { gt: new Date(earliest) } }],
            },
            orderBy: [{ userId: 'asc' }, { startedAt: 'asc' }],
          });
          const segments = await tx.wfmShiftSegment.findMany({
            where: { instanceId: { in: today.map((item) => item.id) } },
          });
          const leave = await tx.wfmTimeOffRequest.findMany({
            where: {
              userId: { in: userIds },
              status: 'APPROVED',
              endDate: { gte: toDate(addDays(fromDate(new Date(nowMs - WINDOW_MS)), -1)) },
              startDate: { lte: toDate(addDays(fromDate(new Date(nowMs + WINDOW_MS)), 1)) },
            },
          });
          const excused = await tx.wfmAdherenceException.findMany({
            where: {
              userId: { in: userIds },
              status: 'EXCUSED',
              endUtc: { gt: new Date(nowMs - WINDOW_MS) },
              startUtc: { lt: now },
            },
          });
          const alerts: Prisma.WfmRtaAlertCreateManyInput[] = [];
          for (const userId of userIds) {
            const shifts: LiveShift[] = today
              .filter((item) => item.userId === userId)
              .map((item) => ({
                instanceId: item.id,
                siteId: item.siteId,
                dateLocal: fromDate(item.dateLocal),
                startMs: item.startUtc.getTime(),
                endMs: item.endUtc.getTime(),
                segments: segments
                  .filter((segment) => segment.instanceId === item.id)
                  .map((segment) => ({
                    activity: segment.activityCode,
                    startMs: segment.startUtc.getTime(),
                    endMs: segment.endUtc.getTime(),
                  })),
              }));
            const states: StateSpan[] = logs
              .filter((log) => log.userId === userId)
              .map((log) => ({
                state: log.state as AgentState,
                reasonCode: log.reasonCode ?? log.reason ?? null,
                startMs: log.startedAt.getTime(),
                endMs: (log.endedAt ?? now).getTime(),
              }));
            const zone = shifts[0] ? (sites.get(shifts[0].siteId) ?? 'UTC') : 'UTC';
            const excluded = [
              ...leave
                .filter((row) => row.userId === userId)
                .map((row) =>
                  spanInstants(
                    {
                      startDate: fromDate(row.startDate),
                      endDate: fromDate(row.endDate),
                      startLocal: row.startLocal,
                      endLocal: row.endLocal,
                    },
                    zone,
                  ),
                ),
              ...excused
                .filter((row) => row.userId === userId)
                .map((row) => ({ startMs: row.startUtc.getTime(), endMs: row.endUtc.getTime() })),
            ];
            const row = liveRow({ nowMs, shifts, states, reasonMap, settings, excluded });
            const values = {
              state: row.state,
              stateSince: row.stateSinceMs === null ? null : new Date(row.stateSinceMs),
              reasonCode: row.reasonCode,
              siteId: row.shift?.siteId ?? null,
              dateLocal: row.shift ? toDate(row.shift.dateLocal) : null,
              shiftStartUtc: row.shift ? new Date(row.shift.startMs) : null,
              shiftEndUtc: row.shift ? new Date(row.shift.endMs) : null,
              scheduledActivity: row.scheduledActivity,
              inAdherence: row.inAdherence,
              outSince: row.outSinceMs === null ? null : new Date(row.outSinceMs),
              scheduledSecToday: row.scheduledSecToday,
              adherentSecToday: row.adherentSecToday,
              computedAt: now,
            };
            await tx.wfmRtaState.upsert({
              where: { tenantId_userId: { tenantId, userId } },
              create: { tenantId, userId, ...values },
              update: values,
            });
            if (row.outSinceMs !== null && nowMs - row.outSinceMs >= settings.alertSec * 1000)
              alerts.push({
                id: randomUUID(),
                tenantId,
                userId,
                outSince: new Date(row.outSinceMs),
                alertedAt: now,
                expectedActivity: row.scheduledActivity ?? 'WORK',
                actualState: row.state,
              });
          }
          let raised = 0;
          if (alerts.length)
            raised = (await tx.wfmRtaAlert.createMany({ data: alerts, skipDuplicates: true }))
              .count;
          await tx.wfmRtaState.deleteMany({ where: { userId: { notIn: userIds } } });
          return { rows: userIds.length, alerts: raised };
        }
        await tx.wfmRtaState.deleteMany({});
        return { rows: 0, alerts: 0 };
      },
      HEAVY,
    );
  }

  private async settingsOf(tx: Tx): Promise<AdherenceSettings & { alertSec: number }> {
    const row = await tx.wfmAdherenceSettings.findFirst();
    return row
      ? { graceSec: row.graceSec, exceptionMinSec: row.exceptionMinSec, alertSec: row.alertSec }
      : { ...DEFAULT_ADHERENCE_SETTINGS, alertSec: DEFAULT_ALERT_SEC };
  }

  // ───────────────────────────── reading (API) ─────────────────────────────

  /** The live rows the caller may see, the longest out of adherence first. */
  board(actor: WfmActor, query: { groupId?: unknown; teamId?: unknown }): Promise<BoardView> {
    const groupId = query.groupId === undefined ? undefined : uuid(query.groupId, 'groupId');
    const teamId = query.teamId === undefined ? undefined : uuid(query.teamId, 'teamId');
    const now = this.now();
    return this.run(actor.tenantId, async (tx) => {
      const scope = await this.scope(tx, actor);
      const settingsRow = await tx.wfmAdherenceSettings.findFirst();
      // a Supervisor asking for another team gets nothing, never that team
      const team = scope.teamId ?? teamId;
      const people =
        scope.teamId !== undefined && teamId !== undefined && teamId !== scope.teamId
          ? []
          : await tx.user.findMany({
              where: { isActive: true, ...(team !== undefined ? { teamId: team } : {}) },
              select: { id: true, displayName: true, teamId: true },
            });
      let userIds = people.map((person) => person.id);
      if (groupId !== undefined) {
        // "today" of the group's site, not of the server
        const group = await tx.wfmPlanningGroup.findUnique({
          where: { id: groupId },
          select: { siteId: true },
        });
        const site = group
          ? await tx.site.findUnique({ where: { id: group.siteId }, select: { timezone: true } })
          : null;
        const today = toDate(localDateAt(site?.timezone ?? 'UTC', now));
        const members = new Set(
          (
            await tx.wfmPlanningGroupMember.findMany({
              where: {
                groupId,
                startDate: { lte: today },
                OR: [{ endDate: null }, { endDate: { gte: today } }],
              },
              select: { userId: true },
            })
          ).map((member) => member.userId),
        );
        userIds = userIds.filter((id) => members.has(id));
      }
      const byId = new Map(people.map((person) => [person.id, person]));
      const rows = await tx.wfmRtaState.findMany({
        where: { userId: { in: userIds } },
        // the rows out of adherence the longest come first, so a cut never hides them
        orderBy: [{ outSince: { sort: 'asc', nulls: 'last' } }, { userId: 'asc' }],
        take: RTA_BOARD_MAX,
      });
      const openAlerts = await tx.wfmRtaAlert.count({
        where: { userId: { in: userIds }, acknowledgedAt: null },
      });
      const view: BoardRow[] = rows.map((row) => {
        const person = byId.get(row.userId)!;
        return {
          userId: row.userId,
          userName: person.displayName,
          teamId: person.teamId,
          state: (row.state as AgentState | null) ?? null,
          stateSince: row.stateSince?.toISOString() ?? null,
          reasonCode: row.reasonCode,
          scheduledActivity: row.scheduledActivity,
          shift:
            row.shiftStartUtc && row.shiftEndUtc && row.siteId && row.dateLocal
              ? {
                  startUtc: row.shiftStartUtc.toISOString(),
                  endUtc: row.shiftEndUtc.toISOString(),
                  siteId: row.siteId,
                  dateLocal: fromDate(row.dateLocal),
                }
              : null,
          inAdherence: row.inAdherence,
          outSince: row.outSince?.toISOString() ?? null,
          outSec: row.outSince
            ? Math.max(0, Math.round((now.getTime() - row.outSince.getTime()) / 1000))
            : 0,
          scheduledSecToday: row.scheduledSecToday,
          adherentSecToday: row.adherentSecToday,
          adherencePctToday: percent(row.adherentSecToday, row.scheduledSecToday),
          computedAt: row.computedAt.toISOString(),
        };
      });
      view.sort((left, right) => {
        if (left.inAdherence !== right.inAdherence) return left.inAdherence ? 1 : -1;
        if (!left.inAdherence) return right.outSec - left.outSec;
        return (
          left.userName.localeCompare(right.userName) || left.userId.localeCompare(right.userId)
        );
      });
      const byActivity: Record<string, number> = {};
      const byState: Record<string, number> = {};
      let offSchedule = 0;
      for (const row of view) {
        if (row.scheduledActivity)
          byActivity[row.scheduledActivity] = (byActivity[row.scheduledActivity] ?? 0) + 1;
        else if (row.state && row.state !== 'OFFLINE') offSchedule += 1;
        const state = row.state ?? 'NONE';
        byState[state] = (byState[state] ?? 0) + 1;
      }
      const computedAt = rows.reduce<Date | null>(
        (latest, row) => (!latest || row.computedAt > latest ? row.computedAt : latest),
        null,
      );
      return {
        rows: view,
        summary: {
          total: view.length,
          // only people with a shift count as in adherence; the rest are off schedule or idle
          inAdherence: view.filter((row) => row.inAdherence && row.shift).length,
          outOfAdherence: view.filter((row) => !row.inAdherence).length,
          offSchedule,
          byActivity,
          byState,
          openAlerts,
        },
        settings: {
          alertSec: settingsRow?.alertSec ?? DEFAULT_ALERT_SEC,
          goodPct: settingsRow?.goodPct ?? 90,
          fairPct: settingsRow?.fairPct ?? 80,
          graceSec: settingsRow?.graceSec ?? DEFAULT_ADHERENCE_SETTINGS.graceSec,
        },
        computedAt: computedAt?.toISOString() ?? null,
        serverTime: now.toISOString(),
      };
    });
  }

  /** One agent's day: shifts with segments, the state log around them and the day's exceptions. */
  timeline(actor: WfmActor, id: string, date?: unknown): Promise<TimelineView> {
    const userId = uuid(id, 'userId');
    const now = this.now();
    return this.run(actor.tenantId, async (tx) => {
      const person = await this.visiblePerson(tx, actor, userId);
      const instances = await tx.wfmShiftInstance.findMany({
        where: {
          userId,
          endUtc: { gt: new Date(now.getTime() - 40 * 24 * 60 * 60_000) },
          startUtc: { lt: new Date(now.getTime() + WINDOW_MS) },
        },
        orderBy: { startUtc: 'asc' },
      });
      const sites = new Map(
        (
          await tx.site.findMany({
            where: { id: { in: [...new Set(instances.map((item) => item.siteId))] } },
            select: { id: true, timezone: true },
          })
        ).map((site) => [site.id, site.timezone]),
      );
      const zone = instances.at(-1) ? (sites.get(instances.at(-1)!.siteId) ?? 'UTC') : null;
      let dateLocal: string;
      if (date === undefined) dateLocal = localDateAt(zone ?? 'UTC', now);
      else if (isLocalDate(date)) dateLocal = date;
      else throw new WfmError('INVALID_INPUT', 'date');
      const shifts = instances.filter((item) => fromDate(item.dateLocal) === dateLocal);
      const segments = await tx.wfmShiftSegment.findMany({
        where: { instanceId: { in: shifts.map((item) => item.id) } },
        orderBy: { startUtc: 'asc' },
      });
      const windowStart = shifts.length
        ? Math.min(...shifts.map((item) => item.startUtc.getTime())) - 2 * 60 * 60_000
        : now.getTime() - 24 * 60 * 60_000;
      const windowEnd = Math.min(
        now.getTime(),
        shifts.length
          ? Math.max(...shifts.map((item) => item.endUtc.getTime())) + 2 * 60 * 60_000
          : now.getTime(),
      );
      const logs = await tx.agentStateLog.findMany({
        where: {
          userId,
          startedAt: { lte: new Date(windowEnd) },
          OR: [{ endedAt: null }, { endedAt: { gt: new Date(windowStart) } }],
        },
        orderBy: { startedAt: 'asc' },
      });
      const exceptions = await tx.wfmAdherenceException.findMany({
        where: { userId, dateLocal: toDate(dateLocal) },
        orderBy: { startUtc: 'asc' },
      });
      const names = await this.names(
        tx,
        exceptions.flatMap((item) => item.decidedByUserId ?? []),
      );
      return {
        userId,
        userName: person.displayName,
        dateLocal,
        timezone: shifts[0] ? (sites.get(shifts[0].siteId) ?? null) : zone,
        shifts: shifts.map((item) => ({
          instanceId: item.id,
          startUtc: item.startUtc.toISOString(),
          endUtc: item.endUtc.toISOString(),
          templateCode: item.templateCode,
          segments: segments
            .filter((segment) => segment.instanceId === item.id)
            .map((segment) => ({
              activity: segment.activityCode,
              startUtc: segment.startUtc.toISOString(),
              endUtc: segment.endUtc.toISOString(),
            })),
        })),
        states: logs.map((log) => ({
          state: log.state as AgentState,
          reasonCode: log.reasonCode ?? log.reason ?? null,
          startUtc: log.startedAt.toISOString(),
          endUtc: log.endedAt?.toISOString() ?? null,
        })),
        exceptions: exceptions.map((item) =>
          exceptionView(item, person.displayName, names.get(item.decidedByUserId ?? '') ?? null),
        ),
      };
    });
  }

  // ───────────────────────────── alerts ─────────────────────────────

  alerts(actor: WfmActor, query: { open?: unknown }): Promise<AlertView[]> {
    const openOnly = query.open === undefined || query.open === 'true' || query.open === true;
    return this.run(actor.tenantId, async (tx) => {
      const scope = await this.scope(tx, actor);
      const people = await this.peopleIn(tx, scope);
      const rows = await tx.wfmRtaAlert.findMany({
        where: {
          userId: { in: [...people.keys()] },
          ...(openOnly ? { acknowledgedAt: null } : {}),
        },
        orderBy: [{ alertedAt: 'desc' }, { id: 'asc' }],
        take: RTA_ALERTS_MAX,
      });
      const names = await this.names(
        tx,
        rows.flatMap((row) => row.acknowledgedByUserId ?? []),
      );
      return rows.map((row) => alertView(row, people.get(row.userId)?.displayName ?? '', names));
    });
  }

  /** Marks an alert seen; seeing it twice changes nothing. */
  acknowledgeAlert(actor: WfmActor, id: string): Promise<AlertView> {
    const alertId = uuid(id, 'alertId');
    return this.run(actor.tenantId, async (tx) => {
      const row = await tx.wfmRtaAlert.findUnique({ where: { id: alertId } });
      if (!row) throw new WfmError('ALERT_NOT_FOUND');
      const person = await this.visiblePerson(tx, actor, row.userId);
      const updated = row.acknowledgedAt
        ? row
        : await tx.wfmRtaAlert.update({
            where: { id: alertId },
            data: { acknowledgedByUserId: actor.userId, acknowledgedAt: this.now() },
          });
      const names = await this.names(tx, [updated.acknowledgedByUserId!]);
      return alertView(updated, person.displayName, names);
    });
  }

  // ───────────────────────────── exceptions ─────────────────────────────

  exceptions(
    actor: WfmActor,
    query: { from?: unknown; to?: unknown; status?: unknown },
  ): Promise<ExceptionView[]> {
    const to = query.to === undefined ? fromDate(this.now()) : this.date(query.to, 'to');
    const from = query.from === undefined ? addDays(to, -6) : this.date(query.from, 'from');
    if (from > to || addDays(from, 30) < to) throw new WfmError('INVALID_INPUT', 'from');
    const status = query.status === undefined ? 'ALL' : query.status;
    if (!['OPEN', 'EXCUSED', 'CONFIRMED', 'ALL'].includes(status as string))
      throw new WfmError('INVALID_INPUT', 'status');
    return this.run(actor.tenantId, async (tx) => {
      const scope = await this.scope(tx, actor);
      const people = await this.peopleIn(tx, scope);
      const rows = await tx.wfmAdherenceException.findMany({
        where: {
          userId: { in: [...people.keys()] },
          dateLocal: { gte: toDate(from), lte: toDate(to) },
          ...(status === 'ALL' ? {} : { status: status as string }),
        },
        orderBy: [{ startUtc: 'desc' }, { id: 'asc' }],
        take: RTA_EXCEPTIONS_MAX,
      });
      const names = await this.names(
        tx,
        rows.flatMap((row) => row.decidedByUserId ?? []),
      );
      return rows.map((row) =>
        exceptionView(
          row,
          people.get(row.userId)?.displayName ?? '',
          names.get(row.decidedByUserId ?? '') ?? null,
        ),
      );
    });
  }

  /**
   * Excuses or confirms a stretch (or opens it again). An excused stretch is no longer out of adherence on the
   * board from the next tick and in the daily numbers from the next computation round. Nobody decides their own.
   */
  decideException(actor: WfmActor, id: string, input: unknown): Promise<ExceptionView> {
    const exceptionId = uuid(id, 'exceptionId');
    const body = record(input);
    if (body.status !== 'OPEN' && body.status !== 'EXCUSED' && body.status !== 'CONFIRMED')
      throw new WfmError('INVALID_INPUT', 'status');
    const status = body.status;
    const reason = this.reason(body.reason, false);
    return this.run(actor.tenantId, async (tx) => {
      const row = await tx.wfmAdherenceException.findUnique({ where: { id: exceptionId } });
      if (!row) throw new WfmError('EXCEPTION_NOT_FOUND');
      const person = await this.visiblePerson(tx, actor, row.userId);
      if (row.userId === actor.userId) throw new WfmError('SELF_DECISION');
      // a stretch recorded by hand has no computed counterpart: reopened it would silently vanish next round
      if (status === 'OPEN' && row.source === 'MANUAL')
        throw new WfmError('INVALID_INPUT', 'status');
      const updated = await tx.wfmAdherenceException.update({
        where: { id: exceptionId },
        data:
          status === 'OPEN'
            ? { status, reason: null, decidedByUserId: null, decidedAt: null }
            : { status, reason, decidedByUserId: actor.userId, decidedAt: this.now() },
      });
      const names = await this.names(tx, updated.decidedByUserId ? [updated.decidedByUserId] : []);
      return exceptionView(
        updated,
        person.displayName,
        names.get(updated.decidedByUserId ?? '') ?? null,
      );
    });
  }

  /**
   * Records an excused stretch by hand (an outage, a meeting that was not on the schedule) for an agent the
   * caller may see. The stretch must fall inside one of the agent's published shifts.
   */
  createException(actor: WfmActor, input: unknown): Promise<ExceptionView> {
    const body = record(input);
    const userId = uuid(body.userId, 'userId');
    const startUtc = this.instant(body.startUtc, 'startUtc');
    const endUtc = this.instant(body.endUtc, 'endUtc');
    if (endUtc <= startUtc || endUtc - startUtc > RTA_EXCEPTION_MAX_MS)
      throw new WfmError('INVALID_INPUT', 'endUtc');
    const reason = this.reason(body.reason, true);
    return this.run(actor.tenantId, async (tx) => {
      const person = await this.visiblePerson(tx, actor, userId);
      if (userId === actor.userId) throw new WfmError('SELF_DECISION');
      const shift = await tx.wfmShiftInstance.findFirst({
        where: { userId, startUtc: { lt: new Date(endUtc) }, endUtc: { gt: new Date(startUtc) } },
        orderBy: { startUtc: 'asc' },
      });
      if (!shift) throw new WfmError('EXCEPTION_OUTSIDE_SHIFT', 'startUtc');
      const start = new Date(Math.max(startUtc, shift.startUtc.getTime()));
      const end = new Date(Math.min(endUtc, shift.endUtc.getTime()));
      try {
        const row = await tx.wfmAdherenceException.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            userId,
            siteId: shift.siteId,
            dateLocal: shift.dateLocal,
            startUtc: start,
            endUtc: end,
            expectedActivity: 'WORK',
            actualState: null,
            status: 'EXCUSED',
            source: 'MANUAL',
            reason,
            decidedByUserId: actor.userId,
            decidedAt: this.now(),
          },
        });
        const names = await this.names(tx, [actor.userId]);
        return exceptionView(row, person.displayName, names.get(actor.userId) ?? null);
      } catch (error) {
        if (uniqueViolation(error)) throw new WfmError('INVALID_INPUT', 'startUtc');
        throw error;
      }
    });
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /** a Supervisor their current team, an Admin or a planner everyone; checked in the database */
  private async scope(tx: Tx, actor: WfmActor): Promise<Scope> {
    const me = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, isActive: true, teamId: true },
    });
    if (!me?.isActive) throw new WfmError('FORBIDDEN');
    if (me.role === 'ADMIN' || actor.roles?.includes(WFM_PLANNER_ROLE)) return {};
    if (me.role === 'SUPERVISOR' && me.teamId) return { teamId: me.teamId };
    throw new WfmError('FORBIDDEN');
  }

  private async peopleIn(tx: Tx, scope: Scope) {
    const people = await tx.user.findMany({
      where: scope.teamId !== undefined ? { teamId: scope.teamId } : {},
      select: { id: true, displayName: true, teamId: true },
    });
    return new Map(people.map((person) => [person.id, person]));
  }

  private async visiblePerson(tx: Tx, actor: WfmActor, userId: string) {
    const scope = await this.scope(tx, actor);
    const person = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, displayName: true, teamId: true },
    });
    if (!person || (scope.teamId !== undefined && person.teamId !== scope.teamId))
      throw new WfmError('AGENT_NOT_FOUND', 'userId');
    return person;
  }

  private async names(tx: Tx, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await tx.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, displayName: true },
    });
    return new Map(rows.map((row) => [row.id, row.displayName]));
  }

  private date(value: unknown, field: string): string {
    if (!isLocalDate(value)) throw new WfmError('INVALID_INPUT', field);
    return value;
  }

  private instant(value: unknown, field: string): number {
    const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    if (!Number.isFinite(ms)) throw new WfmError('INVALID_INPUT', field);
    return ms;
  }

  private reason(value: unknown, required: boolean): string | null {
    if (value === undefined || value === null || value === '') {
      if (required) throw new WfmError('INVALID_INPUT', 'reason');
      return null;
    }
    if (typeof value !== 'string' || !value.trim() || value.length > 200)
      throw new WfmError('INVALID_INPUT', 'reason');
    return value.trim();
  }
}

function alertView(
  row: {
    id: string;
    userId: string;
    outSince: Date;
    alertedAt: Date;
    expectedActivity: string;
    actualState: string | null;
    acknowledgedByUserId: string | null;
    acknowledgedAt: Date | null;
  },
  userName: string,
  names: Map<string, string>,
): AlertView {
  return {
    id: row.id,
    userId: row.userId,
    userName,
    outSince: row.outSince.toISOString(),
    alertedAt: row.alertedAt.toISOString(),
    expectedActivity: row.expectedActivity,
    actualState: row.actualState,
    acknowledgedByUserId: row.acknowledgedByUserId,
    acknowledgedByName: row.acknowledgedByUserId
      ? (names.get(row.acknowledgedByUserId) ?? null)
      : null,
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
  };
}

export function exceptionView(
  row: {
    id: string;
    userId: string;
    siteId: string;
    dateLocal: Date;
    startUtc: Date;
    endUtc: Date;
    expectedActivity: string;
    actualState: string | null;
    status: string;
    source: string;
    reason: string | null;
    decidedByUserId: string | null;
    decidedAt: Date | null;
  },
  userName: string,
  decidedByName: string | null,
): ExceptionView {
  return {
    id: row.id,
    userId: row.userId,
    userName,
    siteId: row.siteId,
    dateLocal: fromDate(row.dateLocal),
    startUtc: row.startUtc.toISOString(),
    endUtc: row.endUtc.toISOString(),
    expectedActivity: row.expectedActivity,
    actualState: row.actualState,
    status: row.status as ExceptionStatus,
    source: row.source as 'COMPUTED' | 'MANUAL',
    reason: row.reason,
    decidedByUserId: row.decidedByUserId,
    decidedByName,
    decidedAt: row.decidedAt?.toISOString() ?? null,
  };
}
