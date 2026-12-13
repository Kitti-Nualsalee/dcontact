/**
 * #1202 — planning groups (ADR-008 item 8, plan §5.1): the unit of staffing. Agents inside a group are
 * interchangeable; a queue belongs to one group; an agent has one PRIMARY group at a time and any number of
 * SECONDARY ones. The database keeps the two uniqueness rules (a primary key and an exclusion constraint), so a
 * race between two planners cannot break them; this module checks first to answer with a readable code.
 *
 * Configuration is for admins; reading the list is for everyone who filters the board by group.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { addDays, isLocalTime, localDateAt, minutesOfLocalTime } from './wfm-time.js';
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

export type GroupMemberRole = 'PRIMARY' | 'SECONDARY';

export interface PlanningGroupHours {
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
  openLocal: string;
  /** may be 24:00 */
  closeLocal: string;
}

export interface PlanningGroupView {
  id: string;
  siteId: string;
  siteName: string;
  timezone: string;
  name: string;
  color: string;
  defaultShrinkagePct: number;
  chatConcurrency: number;
  isActive: boolean;
  version: number;
  queueIds: string[];
  /** members whose period covers today (site-local) */
  memberCount: number;
  hours: PlanningGroupHours[];
}

export interface GroupMemberView {
  id: string;
  groupId: string;
  userId: string;
  userName: string;
  teamId: string | null;
  role: GroupMemberRole;
  startDate: string;
  endDate: string | null;
}

export const GROUP_COLOR = /^#[0-9a-f]{6}$/;
export const GROUP_QUEUES_MAX = 50;
export const GROUP_MEMBERS_MAX = 2000;

function groupRow(row: {
  id: string;
  siteId: string;
  name: string;
  color: string;
  defaultShrinkagePct: number;
  chatConcurrency: number;
  isActive: boolean;
  version: number;
}) {
  return {
    id: row.id,
    siteId: row.siteId,
    name: row.name,
    color: row.color,
    defaultShrinkagePct: row.defaultShrinkagePct,
    chatConcurrency: row.chatConcurrency,
    isActive: row.isActive,
    version: row.version,
  };
}

function memberView(
  row: {
    id: string;
    groupId: string;
    userId: string;
    role: string;
    startDate: Date;
    endDate: Date | null;
  },
  user: { displayName: string; teamId: string | null } | undefined,
): GroupMemberView {
  return {
    id: row.id,
    groupId: row.groupId,
    userId: row.userId,
    userName: user?.displayName ?? '',
    teamId: user?.teamId ?? null,
    role: row.role as GroupMemberRole,
    startDate: fromDate(row.startDate),
    endDate: row.endDate ? fromDate(row.endDate) : null,
  };
}

/** the integer in [min, max] a field must hold */
function whole(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new WfmError('INVALID_INPUT', field);
  return value;
}

export class WfmPlanningGroups {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(actor: WfmActor, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, work);
  }

  // ───────────────────────────── groups ─────────────────────────────

  list(actor: WfmActor): Promise<PlanningGroupView[]> {
    return this.run(actor, async (tx) => {
      const rows = await tx.wfmPlanningGroup.findMany({
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      if (!rows.length) return [];
      const ids = rows.map((row) => row.id);
      const sites = new Map(
        (
          await tx.site.findMany({
            where: { id: { in: [...new Set(rows.map((row) => row.siteId))] } },
            select: { id: true, name: true, timezone: true },
          })
        ).map((site) => [site.id, site]),
      );
      const queues = await tx.wfmPlanningGroupQueue.findMany({ where: { groupId: { in: ids } } });
      const hours = await tx.wfmPlanningGroupHours.findMany({
        where: { groupId: { in: ids } },
        orderBy: { weekday: 'asc' },
      });
      // "today" is the site's: the widest window is read, each group counted on its own date
      const now = this.now();
      const members = await tx.wfmPlanningGroupMember.findMany({
        where: {
          groupId: { in: ids },
          startDate: { lte: toDate(addDays(fromDate(now), 1)) },
          OR: [{ endDate: null }, { endDate: { gte: toDate(addDays(fromDate(now), -1)) } }],
        },
        select: { groupId: true, startDate: true, endDate: true },
      });
      const counts = new Map<string, number>();
      for (const row of rows) {
        const today = localDateAt(sites.get(row.siteId)?.timezone ?? 'UTC', now);
        counts.set(
          row.id,
          members.filter(
            (item) =>
              item.groupId === row.id &&
              fromDate(item.startDate) <= today &&
              (item.endDate === null || fromDate(item.endDate) >= today),
          ).length,
        );
      }
      return rows.map((row) => {
        const site = sites.get(row.siteId);
        return {
          ...groupRow(row),
          siteName: site?.name ?? '',
          timezone: site?.timezone ?? 'UTC',
          queueIds: queues.filter((item) => item.groupId === row.id).map((item) => item.queueId),
          memberCount: counts.get(row.id) ?? 0,
          hours: hours
            .filter((item) => item.groupId === row.id)
            .map((item) => ({
              weekday: item.weekday,
              openLocal: item.openLocal,
              closeLocal: item.closeLocal,
            })),
        };
      });
    });
  }

  async create(actor: WfmActor, input: unknown): Promise<PlanningGroupView> {
    const body = record(input);
    const siteId = uuid(body.siteId, 'siteId');
    const groupName = name(body.name);
    const color = this.color(body.color ?? '#0f766e');
    const defaultShrinkagePct = whole(body.defaultShrinkagePct ?? 0, 'defaultShrinkagePct', 0, 90);
    const chatConcurrency = whole(body.chatConcurrency ?? 1, 'chatConcurrency', 1, 20);
    try {
      const id = await this.run(actor, async (tx) => {
        const site = await tx.site.findUnique({ where: { id: siteId } });
        if (!site) throw new WfmError('SITE_NOT_FOUND', 'siteId');
        if (!site.isActive) throw new WfmError('SITE_INACTIVE', 'siteId');
        const row = await tx.wfmPlanningGroup.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            siteId,
            name: groupName,
            color,
            defaultShrinkagePct,
            chatConcurrency,
          },
        });
        return row.id;
      });
      return (await this.list(actor)).find((group) => group.id === id)!;
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
      throw error;
    }
  }

  /** The site of a group cannot change: its members' shifts were planned in that site's clock. */
  async update(actor: WfmActor, id: string, input: unknown): Promise<PlanningGroupView> {
    const body = record(input);
    const groupId = uuid(id, 'groupId');
    const expected = version(body.expectedVersion);
    const groupName = body.name === undefined ? undefined : name(body.name);
    const color = body.color === undefined ? undefined : this.color(body.color);
    const defaultShrinkagePct =
      body.defaultShrinkagePct === undefined
        ? undefined
        : whole(body.defaultShrinkagePct, 'defaultShrinkagePct', 0, 90);
    const chatConcurrency =
      body.chatConcurrency === undefined
        ? undefined
        : whole(body.chatConcurrency, 'chatConcurrency', 1, 20);
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean')
      throw new WfmError('INVALID_INPUT', 'isActive');
    const isActive = body.isActive as boolean | undefined;
    try {
      await this.run(actor, async (tx) => {
        const changed = await tx.wfmPlanningGroup.updateMany({
          where: { id: groupId, version: expected },
          data: {
            ...(groupName !== undefined ? { name: groupName } : {}),
            ...(color !== undefined ? { color } : {}),
            ...(defaultShrinkagePct !== undefined ? { defaultShrinkagePct } : {}),
            ...(chatConcurrency !== undefined ? { chatConcurrency } : {}),
            ...(isActive !== undefined ? { isActive } : {}),
            version: { increment: 1 },
            updatedAt: this.now(),
          },
        });
        const row = await tx.wfmPlanningGroup.findUnique({ where: { id: groupId } });
        if (!row) throw new WfmError('PLANNING_GROUP_NOT_FOUND');
        if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
      });
      return (await this.list(actor)).find((group) => group.id === groupId)!;
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('NAME_TAKEN', 'name');
      throw error;
    }
  }

  private color(value: unknown): string {
    if (typeof value !== 'string' || !GROUP_COLOR.test(value))
      throw new WfmError('INVALID_INPUT', 'color');
    return value;
  }

  // ───────────────────────────── queues ─────────────────────────────

  /** Replaces the queues of a group; a queue that another group has answers QUEUE_IN_OTHER_GROUP. */
  async setQueues(actor: WfmActor, id: string, input: unknown): Promise<PlanningGroupView> {
    const groupId = uuid(id, 'groupId');
    const body = record(input);
    if (!Array.isArray(body.queueIds) || body.queueIds.length > GROUP_QUEUES_MAX)
      throw new WfmError('INVALID_INPUT', 'queueIds');
    const queueIds = [
      ...new Set(body.queueIds.map((raw, index) => uuid(raw, `queueIds.${index}`))),
    ];
    await this.run(actor, async (tx) => {
      await this.requireGroup(tx, groupId);
      if (queueIds.length) {
        const known = new Set(
          (
            await tx.queue.findMany({
              where: { id: { in: queueIds } },
              select: { id: true },
            })
          ).map((queue) => queue.id),
        );
        queueIds.forEach((queueId, index) => {
          if (!known.has(queueId)) throw new WfmError('QUEUE_NOT_FOUND', `queueIds.${index}`);
        });
        const elsewhere = await tx.wfmPlanningGroupQueue.findFirst({
          where: { queueId: { in: queueIds }, groupId: { not: groupId } },
        });
        if (elsewhere)
          throw new WfmError(
            'QUEUE_IN_OTHER_GROUP',
            `queueIds.${queueIds.indexOf(elsewhere.queueId)}`,
          );
      }
      await tx.wfmPlanningGroupQueue.deleteMany({ where: { groupId } });
      if (queueIds.length)
        await tx.wfmPlanningGroupQueue.createMany({
          data: queueIds.map((queueId) => ({ tenantId: actor.tenantId, groupId, queueId })),
        });
    });
    return (await this.list(actor)).find((group) => group.id === groupId)!;
  }

  // ───────────────────────────── members ─────────────────────────────

  members(actor: WfmActor, id: string): Promise<GroupMemberView[]> {
    const groupId = uuid(id, 'groupId');
    return this.run(actor, async (tx) => {
      await this.requireGroup(tx, groupId);
      const rows = await tx.wfmPlanningGroupMember.findMany({
        where: { groupId },
        orderBy: [{ role: 'asc' }, { startDate: 'asc' }, { id: 'asc' }],
        take: GROUP_MEMBERS_MAX,
      });
      const users = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(rows.map((row) => row.userId))] } },
            select: { id: true, displayName: true, teamId: true },
          })
        ).map((user) => [user.id, user]),
      );
      return rows.map((row) => memberView(row, users.get(row.userId)));
    });
  }

  /**
   * Adds an agent for a period (`endDate` null = open ended). A PRIMARY period that overlaps the agent's other
   * PRIMARY period, in this or another group, answers PRIMARY_GROUP_OVERLAP.
   */
  async addMember(actor: WfmActor, id: string, input: unknown): Promise<GroupMemberView> {
    const groupId = uuid(id, 'groupId');
    const body = record(input);
    const userId = uuid(body.userId, 'userId');
    if (body.role !== 'PRIMARY' && body.role !== 'SECONDARY')
      throw new WfmError('INVALID_INPUT', 'role');
    const role = body.role;
    const startDate = localDate(body.startDate ?? fromDate(this.now()), 'startDate');
    const endDate = body.endDate == null ? null : localDate(body.endDate, 'endDate');
    if (endDate !== null && endDate < startDate) throw new WfmError('INVALID_INPUT', 'endDate');
    try {
      return await this.run(actor, async (tx) => {
        const group = await this.requireGroup(tx, groupId);
        if (!group.isActive) throw new WfmError('PLANNING_GROUP_INACTIVE', 'groupId');
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, displayName: true, teamId: true, isActive: true, role: true },
        });
        if (!user?.isActive || !['AGENT', 'SUPERVISOR'].includes(user.role))
          throw new WfmError('AGENT_NOT_FOUND', 'userId');
        if (role === 'PRIMARY') {
          const overlap = await tx.wfmPlanningGroupMember.findFirst({
            where: {
              userId,
              role: 'PRIMARY',
              startDate: { lte: toDate(endDate ?? '9999-12-31') },
              OR: [{ endDate: null }, { endDate: { gte: toDate(startDate) } }],
            },
          });
          if (overlap) throw new WfmError('PRIMARY_GROUP_OVERLAP', 'startDate');
        }
        const row = await tx.wfmPlanningGroupMember.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            groupId,
            userId,
            role,
            startDate: toDate(startDate),
            endDate: endDate ? toDate(endDate) : null,
          },
        });
        return memberView(row, user);
      });
    } catch (error) {
      // the exclusion constraint caught a race the check above did not see
      if (uniqueViolation(error)) throw new WfmError('PRIMARY_GROUP_OVERLAP', 'startDate');
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.message.includes('wfm_planning_group_members_one_primary')
      )
        throw new WfmError('PRIMARY_GROUP_OVERLAP', 'startDate');
      throw error;
    }
  }

  /**
   * Ends a membership on a date (`endDate`), opens it again (`endDate: null`), or removes it when it has not
   * started yet (a date before the start). A membership that has started is never deleted: it is history.
   */
  async endMember(
    actor: WfmActor,
    id: string,
    memberId: string,
    input: unknown,
  ): Promise<GroupMemberView | null> {
    const groupId = uuid(id, 'groupId');
    const member = uuid(memberId, 'memberId');
    const body = record(input);
    const endDate = body.endDate == null ? null : localDate(body.endDate, 'endDate');
    return this.run(actor, async (tx) => {
      const row = await tx.wfmPlanningGroupMember.findUnique({ where: { id: member } });
      if (!row || row.groupId !== groupId) throw new WfmError('MEMBER_NOT_FOUND');
      const startDate = fromDate(row.startDate);
      const today = fromDate(this.now());
      if (endDate !== null && endDate < startDate) {
        if (startDate <= today) throw new WfmError('INVALID_INPUT', 'endDate');
        await tx.wfmPlanningGroupMember.delete({ where: { id: member } });
        return null;
      }
      try {
        const updated = await tx.wfmPlanningGroupMember.update({
          where: { id: member },
          data: { endDate: endDate === null ? null : toDate(endDate) },
        });
        const user = await tx.user.findUnique({
          where: { id: row.userId },
          select: { displayName: true, teamId: true },
        });
        return memberView(updated, user ?? undefined);
      } catch (error) {
        // opening a PRIMARY membership again may run into a later PRIMARY one
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.message.includes('wfm_planning_group_members_one_primary')
        )
          throw new WfmError('PRIMARY_GROUP_OVERLAP', 'endDate');
        throw error;
      }
    });
  }

  // ───────────────────────────── opening hours ─────────────────────────────

  /** Replaces the opening hours; a weekday without an entry is closed. */
  async setHours(actor: WfmActor, id: string, input: unknown): Promise<PlanningGroupView> {
    const groupId = uuid(id, 'groupId');
    const body = record(input);
    if (!Array.isArray(body.hours) || body.hours.length > 7)
      throw new WfmError('INVALID_INPUT', 'hours');
    const seen = new Set<number>();
    const hours: PlanningGroupHours[] = body.hours.map((raw, index) => {
      const item = record(raw);
      const weekday = whole(item.weekday, `hours.${index}.weekday`, 0, 6);
      if (seen.has(weekday)) throw new WfmError('INVALID_INPUT', `hours.${index}.weekday`);
      seen.add(weekday);
      if (!isLocalTime(item.openLocal))
        throw new WfmError('INVALID_INPUT', `hours.${index}.openLocal`);
      const closeLocal = item.closeLocal;
      if (closeLocal !== '24:00' && !isLocalTime(closeLocal))
        throw new WfmError('INVALID_INPUT', `hours.${index}.closeLocal`);
      const closeMin = closeLocal === '24:00' ? 1440 : minutesOfLocalTime(closeLocal as string);
      if (closeMin <= minutesOfLocalTime(item.openLocal))
        throw new WfmError('INVALID_INPUT', `hours.${index}.closeLocal`);
      return { weekday, openLocal: item.openLocal, closeLocal: closeLocal as string };
    });
    await this.run(actor, async (tx) => {
      await this.requireGroup(tx, groupId);
      await tx.wfmPlanningGroupHours.deleteMany({ where: { groupId } });
      if (hours.length)
        await tx.wfmPlanningGroupHours.createMany({
          data: hours.map((item) => ({ tenantId: actor.tenantId, groupId, ...item })),
        });
    });
    return (await this.list(actor)).find((group) => group.id === groupId)!;
  }

  private async requireGroup(tx: Tx, groupId: string) {
    const row = await tx.wfmPlanningGroup.findUnique({ where: { id: groupId } });
    if (!row) throw new WfmError('PLANNING_GROUP_NOT_FOUND', 'groupId');
    return row;
  }
}
