/**
 * #1278 — intraday (plan §6.4, W5 slice one): today of one planning group against its IN_USE forecast, per
 * 15 minutes. Behind now: what arrived (`wfm_interval_stats` only, ADR-008 item 6) and who was really working (the
 * state log). Ahead of now: the forecast scaled by the miss so far, the people that needs, and who the published
 * shifts plan, without their breaks and approved time off. Everything is computed on read and nothing is written:
 * the page advises, a person changes the schedule.
 *
 * People are compared on the floor, not "to schedule": breaks, training and leave of today are already known, so
 * adding shrinkage on top would count them twice.
 */
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { matches, type AgentState } from './wfm-adherence-rules.js';
import {
  CHANNEL_CLASS,
  INTERVAL_MS,
  WFM_CHANNELS,
  intervalsOfDay,
  isWfmChannel,
  plannedByInterval,
  projectedVoice,
  staffChannel,
  type CoverageShift,
  type StaffingTargets,
  type WfmChannel,
} from './wfm-forecast-rules.js';
import {
  mergeSpans,
  presenceOf,
  reforecastFactors,
  staffingGaps,
  type GapKind,
  type Span,
} from './wfm-intraday-rules.js';
import { liveScope } from './wfm-rta.js';
import { WfmError, fromDate, toDate, uuid, type WfmActor } from './wfm-scheduling.js';
import { spanInstants } from './wfm-time-off-rules.js';
import { addDays, localDateAt, localMinutesAt, wallClockToUtc } from './wfm-time.js';

type Tx = Prisma.TransactionClient;

const READ_TIMEOUT_MS = 20_000;
const DAY_MS = 24 * 60 * 60_000;

export interface IntradayGroup {
  id: string;
  name: string;
  timezone: string;
}

export interface IntradayVolume {
  intervalStart: string;
  forecast: number;
  forecastAhtSec: number;
  /** null = not measured (yet), never a zero */
  actual: number | null;
  /** null when nothing answered in the interval has ended */
  actualAhtSec: number | null;
  /** the rest of the day at today's pace; null where the interval was measured */
  reforecast: number | null;
}

export interface IntradayChannel {
  channel: WfmChannel;
  slTargetPct: number;
  slThresholdSec: number;
  /** over the measured intervals */
  actual: number;
  forecastSoFar: number;
  actualAhtSec: number | null;
  forecastAhtSec: number | null;
  /** answered within the queue's own threshold; null for work that is not answered at once */
  actualSlPct: number | null;
  /** the whole day: as forecast, and as it looks now */
  forecastDay: number;
  expectedDay: number;
  intervals: IntradayVolume[];
}

export interface IntradayStaffing {
  intervalStart: string;
  minuteLocal: number;
  phase: 'PAST' | 'NOW' | 'AHEAD';
  /** people on the floor the forecast asked for */
  requiredForecast: number;
  /** the same from what arrived, or from the rest of the day at today's pace */
  required: number;
  planned: number;
  /** people working: most of a past interval, or right now; null ahead of now */
  onFloor: number | null;
  /** on the floor − required up to now, planned − required after */
  net: number;
  /** voice, from the people of `net`; null without calls */
  projectedSlPct: number | null;
}

export interface IntradayGap {
  kind: GapKind;
  startUtc: string;
  endUtc: string;
  /** the largest shortage, or the spare people every interval has */
  net: number;
  /** the most spare people of an interval in it */
  netMax: number;
  /** people of the caller's whose break or other activity falls in a shortage: what could move */
  away: { userId: string; userName: string; activity: string; startUtc: string; endUtc: string }[];
  /** the same for people the caller may not name */
  awayElsewhere: number;
}

export interface IntradayView {
  group: IntradayGroup;
  /** the caller may open the forecasts page: an Admin or a planner */
  canPlan: boolean;
  dateLocal: string;
  serverTime: string;
  /** the actual numbers reach this instant; null = the group's queues were never rolled up (or it has none) */
  measuredThrough: string | null;
  forecasts: { id: string; name: string }[];
  /** channels with work today that no forecast in use covers */
  channelsWithoutForecast: WfmChannel[];
  channels: IntradayChannel[];
  members: number;
  /** people with a published shift today */
  withShift: number;
  onFloorNow: number;
  staffing: IntradayStaffing[];
  gaps: IntradayGap[];
}

const round2 = (value: number) => Math.round(value * 100) / 100;

export class WfmIntraday {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work, {
      timeout: READ_TIMEOUT_MS,
    });
  }

  /** The active groups the caller may open: a Supervisor those with someone of their team in them today */
  groups(actor: WfmActor): Promise<IntradayGroup[]> {
    return this.run(actor.tenantId, async (tx) => {
      const scope = await liveScope(tx, actor);
      const rows = await tx.wfmPlanningGroup.findMany({
        where: { isActive: true },
        select: { id: true, name: true, siteId: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      const zones = await this.zones(
        tx,
        rows.map((row) => row.siteId),
      );
      const groups = rows.map((row) => ({
        id: row.id,
        name: row.name,
        timezone: zones.get(row.siteId) ?? 'UTC',
      }));
      if (scope.teamId === undefined) return groups;
      const visible: IntradayGroup[] = [];
      for (const group of groups)
        if (await this.teamIn(tx, scope.teamId, group)) visible.push(group);
      return visible;
    });
  }

  /** Today of one group. A group outside the caller's team answers as if it did not exist. */
  today(actor: WfmActor, query: { groupId?: unknown }): Promise<IntradayView> {
    const groupId = uuid(query.groupId, 'groupId');
    const now = this.now();
    return this.run(actor.tenantId, async (tx) => {
      const scope = await liveScope(tx, actor);
      const row = await tx.wfmPlanningGroup.findUnique({ where: { id: groupId } });
      if (!row?.isActive) throw new WfmError('PLANNING_GROUP_NOT_FOUND', 'groupId');
      const zones = await this.zones(tx, [row.siteId]);
      const group: IntradayGroup = {
        id: row.id,
        name: row.name,
        timezone: zones.get(row.siteId) ?? 'UTC',
      };
      if (scope.teamId !== undefined && !(await this.teamIn(tx, scope.teamId, group)))
        throw new WfmError('PLANNING_GROUP_NOT_FOUND', 'groupId');

      const nowMs = now.getTime();
      const dateLocal = localDateAt(group.timezone, now);
      const starts = intervalsOfDay(group.timezone, dateLocal).map((start) => start.getTime());
      const dayStart = wallClockToUtc(group.timezone, dateLocal, 0).getTime();
      const dayEnd = wallClockToUtc(group.timezone, addDays(dateLocal, 1), 0).getTime();

      const measuredThroughMs = await this.measuredThrough(tx, groupId);
      const measured = (startMs: number) =>
        measuredThroughMs !== null && startMs + INTERVAL_MS <= measuredThroughMs;
      const work = await this.work(tx, groupId, dateLocal, starts, dayStart, dayEnd, measured);
      const people = await this.people(tx, group, dateLocal, dayStart, dayEnd, nowMs);

      const staffing: IntradayStaffing[] = work.forecasts.length
        ? starts.map((startMs, index) => {
            const phase =
              startMs + INTERVAL_MS <= nowMs ? 'PAST' : startMs <= nowMs ? 'NOW' : 'AHEAD';
            const planned = people.planned.get(startMs) ?? 0;
            const onFloor =
              phase === 'PAST'
                ? (people.worked.get(startMs) ?? 0)
                : phase === 'NOW'
                  ? people.onFloorNow
                  : null;
            const required = work.required[index]!;
            const voice = work.voice[index]!;
            const staffed = onFloor ?? planned;
            const outcome = projectedVoice(staffed, [
              {
                scheduled: required,
                onFloor: required,
                voiceOnFloor: voice.onFloor,
                voiceVolume: voice.volume,
                voiceAhtSec: voice.ahtSec,
                slThresholdSec: voice.slThresholdSec,
              },
            ]);
            return {
              intervalStart: new Date(startMs).toISOString(),
              minuteLocal: localMinutesAt(group.timezone, new Date(startMs)),
              phase,
              requiredForecast: work.requiredForecast[index]!,
              required,
              planned,
              onFloor,
              net: staffed - required,
              projectedSlPct:
                outcome.offered > 0 ? round2((outcome.withinSl / outcome.offered) * 100) : null,
            };
          })
        : [];
      const gaps = staffingGaps(
        staffing.flatMap((slot, index) =>
          slot.phase === 'PAST'
            ? []
            : [{ startMs: starts[index]!, required: slot.required, net: slot.net }],
        ),
      ).map((gap) => {
        const inGap =
          gap.kind === 'SHORT'
            ? people.away.filter(
                (item) => item.startMs < gap.endMs && item.endMs > Math.max(gap.startMs, nowMs),
              )
            : [];
        const named = inGap.filter(
          (item) => scope.teamId === undefined || item.teamId === scope.teamId,
        );
        return {
          kind: gap.kind,
          startUtc: new Date(gap.startMs).toISOString(),
          endUtc: new Date(gap.endMs).toISOString(),
          net: gap.net,
          netMax: gap.netMax,
          away: named.map((item) => ({
            userId: item.userId,
            userName: item.userName,
            activity: item.activity,
            startUtc: new Date(item.startMs).toISOString(),
            endUtc: new Date(item.endMs).toISOString(),
          })),
          awayElsewhere: new Set(
            inGap.filter((item) => !named.includes(item)).map((item) => item.userId),
          ).size,
        };
      });
      return {
        group,
        canPlan: scope.teamId === undefined,
        dateLocal,
        serverTime: now.toISOString(),
        measuredThrough:
          measuredThroughMs === null ? null : new Date(measuredThroughMs).toISOString(),
        forecasts: work.forecasts,
        channelsWithoutForecast: work.channelsWithoutForecast,
        channels: work.channels,
        members: people.members,
        withShift: people.withShift,
        onFloorNow: people.onFloorNow,
        staffing,
        gaps,
      };
    });
  }

  // ───────────────────────────── work ─────────────────────────────

  /** the end of the last interval every queue of the group has been rolled up for */
  private async measuredThrough(tx: Tx, groupId: string): Promise<number | null> {
    const queues = await tx.wfmPlanningGroupQueue.findMany({
      where: { groupId },
      select: { rolledUpAt: true },
    });
    if (!queues.length || queues.some((queue) => queue.rolledUpAt === null)) return null;
    const earliest = Math.min(...queues.map((queue) => queue.rolledUpAt!.getTime()));
    return Math.floor(earliest / INTERVAL_MS) * INTERVAL_MS;
  }

  private async work(
    tx: Tx,
    groupId: string,
    dateLocal: string,
    starts: readonly number[],
    dayStart: number,
    dayEnd: number,
    measured: (startMs: number) => boolean,
  ) {
    const day = toDate(dateLocal);
    const forecasts = await tx.wfmForecast.findMany({
      where: { groupId, status: 'IN_USE', startDate: { lte: day }, endDate: { gte: day } },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
    const stats = await tx.wfmIntervalStat.findMany({
      where: { groupId, intervalStart: { gte: new Date(dayStart), lt: new Date(dayEnd) } },
    });
    const statOf = new Map(
      stats.map((row) => [`${row.channel}|${row.intervalStart.getTime()}`, row]),
    );
    const required = starts.map(() => 0);
    const requiredForecast = starts.map(() => 0);
    const voice = starts.map(() => ({ onFloor: 0, volume: 0, ahtSec: 0, slThresholdSec: 20 }));
    const channels: IntradayChannel[] = [];
    const used = new Set<string>();
    for (const channel of WFM_CHANNELS) {
      // the forecast changed last speaks for a channel, as in the schedule's staffing rows
      const forecast = forecasts.find((row) => row.channels.includes(channel));
      if (!forecast) continue;
      used.add(forecast.id);
      const targets: StaffingTargets = {
        slTargetPct: forecast.slTargetPct,
        slThresholdSec: forecast.slThresholdSec,
        maxOccupancyPct: forecast.maxOccupancyPct,
        shrinkagePct: forecast.shrinkagePct,
        chatConcurrency: forecast.chatConcurrency,
        chatSlowdownPct: forecast.chatSlowdownPct,
        deferrableSlaHours: forecast.deferrableSlaHours,
      };
      // deferrable work is spread over its SLA window, which reaches into the days after today
      const horizon =
        dayEnd +
        (CHANNEL_CLASS[channel] === 'DEFERRABLE' ? forecast.deferrableSlaHours * 3_600_000 : 0);
      const [slots, requirements] = await Promise.all([
        tx.wfmForecastInterval.findMany({
          where: {
            forecastId: forecast.id,
            channel,
            intervalStart: { gte: new Date(dayStart), lt: new Date(horizon) },
          },
          orderBy: { intervalStart: 'asc' },
          select: { intervalStart: true, volume: true, ahtSec: true },
        }),
        tx.wfmStaffingRequirement.findMany({
          where: {
            forecastId: forecast.id,
            channel,
            intervalStart: { gte: new Date(dayStart), lt: new Date(dayEnd) },
          },
          select: { intervalStart: true, onFloor: true },
        }),
      ]);
      const planned = new Map(
        slots.map((slot) => [
          slot.intervalStart.getTime(),
          { volume: Number(slot.volume), ahtSec: slot.ahtSec },
        ]),
      );
      const floor = new Map(requirements.map((row) => [row.intervalStart.getTime(), row.onFloor]));
      const seen = starts.filter(measured).map((startMs) => {
        const stat = statOf.get(`${channel}|${startMs}`);
        const slot = planned.get(startMs);
        return {
          forecastVolume: slot?.volume ?? 0,
          forecastAhtSec: slot?.ahtSec ?? 0,
          actualVolume: stat?.offered ?? 0,
          handled: stat?.handled ?? 0,
          abandoned: stat?.abandoned ?? 0,
          answeredInSl: stat?.answeredInSl ?? 0,
          actualAhtSec: stat?.ahtSec ?? 0,
        };
      });
      const factors = reforecastFactors(seen);
      const demand = (startMs: number, today: boolean) => {
        const slot = planned.get(startMs) ?? { volume: 0, ahtSec: 0 };
        if (!today) return slot;
        const ahtSec = slot.ahtSec * factors.aht;
        if (!measured(startMs)) return { volume: slot.volume * factors.volume, ahtSec };
        const stat = statOf.get(`${channel}|${startMs}`);
        return { volume: stat?.offered ?? 0, ahtSec: stat?.ahtSec || ahtSec };
      };
      const later = slots.map((slot) => slot.intervalStart.getTime()).filter((ms) => ms >= dayEnd);
      const demands = [
        ...starts.map((startMs) => demand(startMs, true)),
        ...later.map((startMs) => demand(startMs, false)),
      ];
      const staffed = staffChannel(channel, demands, targets);
      starts.forEach((startMs, index) => {
        required[index]! += staffed[index]!.onFloor;
        requiredForecast[index]! += floor.get(startMs) ?? 0;
        if (channel === 'VOICE')
          voice[index] = {
            onFloor: staffed[index]!.onFloor,
            volume: demands[index]!.volume,
            ahtSec: demands[index]!.ahtSec,
            slThresholdSec: forecast.slThresholdSec,
          };
      });
      const sum = (pick: (slot: (typeof seen)[number]) => number) =>
        seen.reduce((total, slot) => total + pick(slot), 0);
      const timed = sum((slot) => (slot.actualAhtSec > 0 ? slot.handled : 0));
      const forecastSoFar = sum((slot) => slot.forecastVolume);
      const finished = sum((slot) => slot.handled + slot.abandoned);
      const forecastDay = starts.reduce(
        (total, startMs) => total + (planned.get(startMs)?.volume ?? 0),
        0,
      );
      channels.push({
        channel,
        slTargetPct: forecast.slTargetPct,
        slThresholdSec: forecast.slThresholdSec,
        actual: sum((slot) => slot.actualVolume),
        forecastSoFar: round2(forecastSoFar),
        actualAhtSec: timed
          ? Math.round(sum((slot) => slot.handled * slot.actualAhtSec) / timed)
          : null,
        forecastAhtSec:
          forecastSoFar > 0
            ? Math.round(sum((slot) => slot.forecastVolume * slot.forecastAhtSec) / forecastSoFar)
            : null,
        actualSlPct:
          CHANNEL_CLASS[channel] !== 'DEFERRABLE' && finished > 0
            ? round2((sum((slot) => slot.answeredInSl) / finished) * 100)
            : null,
        forecastDay: round2(forecastDay),
        expectedDay: round2(starts.reduce((total, _, index) => total + demands[index]!.volume, 0)),
        intervals: starts.map((startMs, index) => {
          const stat = statOf.get(`${channel}|${startMs}`);
          const known = measured(startMs);
          return {
            intervalStart: new Date(startMs).toISOString(),
            forecast: planned.get(startMs)?.volume ?? 0,
            forecastAhtSec: planned.get(startMs)?.ahtSec ?? 0,
            actual: known ? (stat?.offered ?? 0) : null,
            actualAhtSec: known ? stat?.ahtSec || null : null,
            reforecast: known ? null : round2(demands[index]!.volume),
          };
        }),
      });
    }
    const covered = new Set(channels.map((item) => item.channel));
    return {
      channels,
      required,
      requiredForecast,
      voice,
      forecasts: forecasts
        .filter((forecast) => used.has(forecast.id))
        .map((forecast) => ({ id: forecast.id, name: forecast.name })),
      channelsWithoutForecast: [
        ...new Set(stats.filter((row) => row.offered > 0).map((row) => row.channel)),
      ]
        .filter(isWfmChannel)
        .filter((channel) => !covered.has(channel)),
    };
  }

  // ───────────────────────────── people ─────────────────────────────

  /** the group's PRIMARY members (a SECONDARY one is counted by their own group, as in the staffing rows) */
  private async people(
    tx: Tx,
    group: IntradayGroup,
    dateLocal: string,
    dayStart: number,
    dayEnd: number,
    nowMs: number,
  ) {
    const dayBefore = addDays(dateLocal, -1);
    const memberships = await tx.wfmPlanningGroupMember.findMany({
      where: {
        groupId: group.id,
        role: 'PRIMARY',
        startDate: { lte: toDate(dateLocal) },
        // yesterday's members may still be on a night shift
        OR: [{ endDate: null }, { endDate: { gte: toDate(dayBefore) } }],
      },
      select: { userId: true, startDate: true, endDate: true },
    });
    const memberOn = (userId: string, date: string) =>
      memberships.some(
        (row) =>
          row.userId === userId &&
          fromDate(row.startDate) <= date &&
          (row.endDate === null || fromDate(row.endDate) >= date),
      );
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(memberships.map((row) => row.userId))] }, isActive: true },
      select: { id: true, displayName: true, teamId: true },
    });
    const userIds = users.map((user) => user.id);
    const current = userIds.filter((userId) => memberOn(userId, dateLocal));
    const instances = (
      await tx.wfmShiftInstance.findMany({
        where: {
          userId: { in: userIds },
          // the lower bound keeps the read on the index; no shift is two days long
          startUtc: { gte: new Date(dayStart - 2 * DAY_MS), lt: new Date(dayEnd) },
          endUtc: { gt: new Date(dayStart) },
        },
        orderBy: [{ startUtc: 'asc' }, { id: 'asc' }],
      })
    ).filter((shift) => memberOn(shift.userId, fromDate(shift.dateLocal)));
    const [segments, activities, reasons, leave, logs] = await Promise.all([
      tx.wfmShiftSegment.findMany({
        where: { instanceId: { in: instances.map((shift) => shift.id) } },
      }),
      tx.wfmActivityType.findMany({ select: { code: true, category: true } }),
      tx.wfmStateActivityMap.findMany(),
      tx.wfmTimeOffRequest.findMany({
        where: {
          userId: { in: userIds },
          status: 'APPROVED',
          startDate: { lte: toDate(addDays(dateLocal, 1)) },
          endDate: { gte: toDate(dayBefore) },
        },
      }),
      tx.agentStateLog.findMany({
        where: {
          userId: { in: current },
          // open rows have an index of their own; closed ones need a lower bound, or every poll reads all history
          OR: [
            { endedAt: null, startedAt: { lt: new Date(nowMs) } },
            {
              endedAt: { gt: new Date(dayStart) },
              startedAt: { gte: new Date(dayStart - DAY_MS), lt: new Date(nowMs) },
            },
          ],
        },
        select: {
          userId: true,
          state: true,
          reason: true,
          reasonCode: true,
          startedAt: true,
          endedAt: true,
        },
      }),
    ]);
    const productive = new Set(
      activities.filter((activity) => activity.category === 'PRODUCTIVE').map((item) => item.code),
    );
    productive.add('WORK');
    const reasonMap = new Map(reasons.map((row) => [row.reasonCode, row.activityCode]));
    const byId = new Map(users.map((user) => [user.id, user]));

    const away: (Span & {
      userId: string;
      userName: string;
      teamId: string | null;
      activity: string;
    })[] = [];
    const shifts: CoverageShift[] = instances.map((shift) => {
      const startMs = shift.startUtc.getTime();
      const endMs = shift.endUtc.getTime();
      const user = byId.get(shift.userId)!;
      const off = leave
        .filter((row) => row.userId === shift.userId)
        .map((row) =>
          spanInstants(
            {
              startDate: fromDate(row.startDate),
              endDate: fromDate(row.endDate),
              startLocal: row.startLocal,
              endLocal: row.endLocal,
            },
            group.timezone,
          ),
        );
      const pauses = segments
        .filter((segment) => segment.instanceId === shift.id)
        .filter((segment) => !productive.has(segment.activityCode))
        .map((segment) => ({
          startMs: segment.startUtc.getTime(),
          endMs: segment.endUtc.getTime(),
          activity: segment.activityCode,
        }));
      for (const pause of pauses)
        // a break inside approved time off cannot be moved to help
        if (!off.some((span) => span.startMs < pause.endMs && span.endMs > pause.startMs))
          away.push({
            ...pause,
            userId: user.id,
            userName: user.displayName,
            teamId: user.teamId,
          });
      return { startMs, endMs, away: mergeSpans([...pauses, ...off]) };
    });

    const workingSpans = new Map<string, Span[]>();
    const workingNow = new Set<string>();
    for (const log of logs) {
      const state = {
        state: log.state as AgentState,
        reasonCode: log.reasonCode ?? log.reason ?? null,
        startMs: Math.max(dayStart, log.startedAt.getTime()),
        endMs: Math.min(nowMs, log.endedAt?.getTime() ?? nowMs),
      };
      const mapped = state.reasonCode ? reasonMap.get(state.reasonCode) : undefined;
      const working =
        matches('WORK', state, reasonMap) ||
        (state.state === 'BREAK' && mapped !== undefined && productive.has(mapped));
      if (!working) continue;
      workingSpans.set(log.userId, [...(workingSpans.get(log.userId) ?? []), state]);
      if (log.endedAt === null || log.endedAt.getTime() > nowMs) workingNow.add(log.userId);
    }
    away.sort(
      (left, right) => left.startMs - right.startMs || left.userName.localeCompare(right.userName),
    );
    return {
      members: current.length,
      withShift: new Set(
        instances.filter((shift) => fromDate(shift.dateLocal) === dateLocal).map((s) => s.userId),
      ).size,
      onFloorNow: workingNow.size,
      planned: plannedByInterval(shifts),
      worked: plannedByInterval(
        [...workingSpans.values()].flatMap((spans) => presenceOf(spans) ?? []),
      ),
      away,
    };
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async zones(tx: Tx, siteIds: readonly string[]): Promise<Map<string, string>> {
    const sites = await tx.site.findMany({
      where: { id: { in: [...new Set(siteIds)] } },
      select: { id: true, timezone: true },
    });
    return new Map(sites.map((site) => [site.id, site.timezone]));
  }

  /** whether someone of the team is in the group on the group's today, in either role */
  private async teamIn(tx: Tx, teamId: string, group: IntradayGroup): Promise<boolean> {
    const today = toDate(localDateAt(group.timezone, this.now()));
    const members = await tx.wfmPlanningGroupMember.findMany({
      where: {
        groupId: group.id,
        startDate: { lte: today },
        OR: [{ endDate: null }, { endDate: { gte: today } }],
      },
      select: { userId: true },
    });
    if (!members.length) return false;
    const found = await tx.user.count({
      where: { id: { in: members.map((row) => row.userId) }, teamId, isActive: true },
    });
    return found > 0;
  }
}
