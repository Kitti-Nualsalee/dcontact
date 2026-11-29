/**
 * #1080 — time off, round one: an agent asks, the Supervisor of the agent's team or an Admin decides
 * (docs/workforce-management.md §10, §13; owner 29 Nov 2026). No quota yet. An approved request becomes a hard
 * rule of scheduling (`ON_TIME_OFF`), which blocks publishing; nothing is re-planned automatically.
 *
 * Who may decide is read from the database on every call (role, active account, current team), never from the
 * token alone, the same way Supervisor access to calls works (#967, #971). Nobody decides their own request.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  BUILT_IN_TIME_OFF_TYPES,
  TIME_OFF_BACKDATE_DAYS,
  TIME_OFF_NOTE_MAX,
  TIME_OFF_TYPE_CODE,
  TimeOffInputError,
  intervalsOverlap,
  parseSpan,
  spanInstants,
  spansOverlap,
  type TimeOffSpan,
  type TimeOffType,
} from './wfm-time-off-rules.js';
import { addDays } from './wfm-time.js';
import {
  WfmError,
  fromDate,
  name,
  record,
  toDate,
  uniqueViolation,
  uuid,
  version,
  type WfmActor,
} from './wfm-scheduling.js';

export type TimeOffStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface TimeOffRequestView extends TimeOffSpan {
  id: string;
  userId: string;
  typeCode: string;
  note: string | null;
  status: TimeOffStatus;
  version: number;
  createdAt: string;
  decidedAt: string | null;
  decidedByName: string | null;
  decisionNote: string | null;
}

/** what a decider sees beside a request: the shifts it would leave empty and who else is off then */
export interface TimeOffImpact {
  /** published shifts of the requester inside the request */
  publishedShifts: { dateLocal: string; siteName: string; templateCode: string }[];
  /** approved time off of other people of the same team that overlaps */
  teamAlsoOff: number;
}

export interface TimeOffDecisionItem extends TimeOffRequestView {
  userName: string;
  teamId: string | null;
  impact: TimeOffImpact;
}

const OPEN: TimeOffStatus[] = ['PENDING', 'APPROVED'];
const DECISION_LIST_MAX = 200;
type Tx = Prisma.TransactionClient;
type Row = Awaited<ReturnType<Tx['wfmTimeOffRequest']['findFirstOrThrow']>>;

function spanOf(row: Row): TimeOffSpan {
  return {
    startDate: fromDate(row.startDate),
    endDate: fromDate(row.endDate),
    startLocal: row.startLocal,
    endLocal: row.endLocal,
  };
}

function view(row: Row, deciders: ReadonlyMap<string, string>): TimeOffRequestView {
  return {
    id: row.id,
    userId: row.userId,
    typeCode: row.typeCode,
    ...spanOf(row),
    note: row.note,
    status: row.status as TimeOffStatus,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decidedByName: row.decidedByUserId ? (deciders.get(row.decidedByUserId) ?? null) : null,
    decisionNote: row.decisionNote,
  };
}

function note(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > TIME_OFF_NOTE_MAX)
    throw new WfmError('INVALID_INPUT', field);
  return value.trim() || null;
}

function span(input: Record<string, unknown>): TimeOffSpan {
  try {
    return parseSpan(input);
  } catch (error) {
    if (error instanceof TimeOffInputError) throw new WfmError('INVALID_INPUT', error.field);
    throw error;
  }
}

/** The approved time off of some people, as instants in a time zone, for the scheduling checks. */
export async function approvedTimeOff(
  tx: Tx,
  userIds: readonly string[],
  from: string,
  to: string,
  timeZone: string,
): Promise<
  { userId: string; startMs: number; endMs: number; span: TimeOffSpan; typeCode: string }[]
> {
  if (!userIds.length) return [];
  const rows = await tx.wfmTimeOffRequest.findMany({
    where: {
      userId: { in: [...userIds] },
      status: 'APPROVED',
      startDate: { lte: toDate(to) },
      endDate: { gte: toDate(from) },
    },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
  });
  return rows.map((row) => {
    const span = spanOf(row);
    return { userId: row.userId, typeCode: row.typeCode, span, ...spanInstants(span, timeZone) };
  });
}

export class WfmTimeOff {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private run<T>(actor: WfmActor, work: (tx: Tx) => Promise<T>): Promise<T> {
    // a decision list reads the impact of up to 200 requests: more than the default 5 s on a slow host
    return withTenantDatabaseTransaction(this.database, actor.tenantId, work, { timeout: 30_000 });
  }

  // ───────────────────────────── types ─────────────────────────────

  listTypes(actor: WfmActor): Promise<TimeOffType[]> {
    return this.run(actor, (tx) => this.types(tx));
  }

  private async types(tx: Tx): Promise<TimeOffType[]> {
    const custom = await tx.wfmTimeOffType.findMany({ orderBy: { code: 'asc' } });
    return [
      ...BUILT_IN_TIME_OFF_TYPES,
      ...custom.map((row) => ({
        code: row.code,
        name: row.name,
        isPaid: row.isPaid,
        isActive: row.isActive,
        builtIn: false,
      })),
    ];
  }

  async createType(actor: WfmActor, input: unknown): Promise<TimeOffType> {
    const body = record(input);
    if (typeof body.code !== 'string' || !TIME_OFF_TYPE_CODE.test(body.code))
      throw new WfmError('INVALID_INPUT', 'code');
    const code = body.code;
    if (BUILT_IN_TIME_OFF_TYPES.some((type) => type.code === code))
      throw new WfmError('CODE_TAKEN', 'code');
    const typeName = name(body.name);
    if (typeof body.isPaid !== 'boolean') throw new WfmError('INVALID_INPUT', 'isPaid');
    const isPaid = body.isPaid;
    try {
      await this.run(actor, (tx) =>
        tx.wfmTimeOffType.create({
          data: { id: randomUUID(), tenantId: actor.tenantId, code, name: typeName, isPaid },
        }),
      );
    } catch (error) {
      if (uniqueViolation(error)) throw new WfmError('CODE_TAKEN', 'code');
      throw error;
    }
    return { code, name: typeName, isPaid, isActive: true, builtIn: false };
  }

  /** A tenant's own type can be switched off; requests already made keep their type. */
  async setTypeActive(actor: WfmActor, code: string, input: unknown): Promise<TimeOffType> {
    const body = record(input);
    if (typeof body.isActive !== 'boolean') throw new WfmError('INVALID_INPUT', 'isActive');
    const isActive = body.isActive;
    return this.run(actor, async (tx) => {
      const changed = await tx.wfmTimeOffType.updateMany({ where: { code }, data: { isActive } });
      if (changed.count !== 1) throw new WfmError('TIME_OFF_TYPE_NOT_FOUND', 'code');
      const row = await tx.wfmTimeOffType.findFirstOrThrow({ where: { code } });
      return { code: row.code, name: row.name, isPaid: row.isPaid, isActive, builtIn: false };
    });
  }

  // ───────────────────────────── the agent's own requests ─────────────────────────────

  /** The caller's requests that end from 90 days ago onward, newest first. */
  myRequests(actor: WfmActor): Promise<TimeOffRequestView[]> {
    const since = addDays(fromDate(this.now()), -90);
    return this.run(actor, async (tx) => {
      const rows = await tx.wfmTimeOffRequest.findMany({
        where: { userId: actor.userId, endDate: { gte: toDate(since) } },
        orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
        take: DECISION_LIST_MAX,
      });
      const deciders = await this.names(
        tx,
        rows.flatMap((row) => row.decidedByUserId ?? []),
      );
      return rows.map((row) => view(row, deciders));
    });
  }

  /** An agent or supervisor asks for time off; it may not overlap another open request of theirs. */
  async request(actor: WfmActor, input: unknown): Promise<TimeOffRequestView> {
    const body = record(input);
    const wanted = span(body);
    // time off may start at most 30 days back (a day of slack: "today" here is the UTC date)
    if (wanted.startDate < addDays(fromDate(this.now()), -TIME_OFF_BACKDATE_DAYS - 1))
      throw new WfmError('TIME_OFF_TOO_FAR_BACK', 'startDate');
    if (typeof body.typeCode !== 'string') throw new WfmError('INVALID_INPUT', 'typeCode');
    const typeCode = body.typeCode;
    const text = note(body.note, 'note');
    return this.run(actor, async (tx) => {
      // one request at a time per person, so two overlapping requests cannot both pass the check
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended('wfm-time-off:' || ${actor.userId}, 0))`;
      const me = await tx.user.findUnique({
        where: { id: actor.userId },
        select: { isActive: true, role: true },
      });
      if (!me?.isActive || !['AGENT', 'SUPERVISOR'].includes(me.role))
        throw new WfmError('FORBIDDEN');
      const type = (await this.types(tx)).find((item) => item.code === typeCode);
      if (!type) throw new WfmError('TIME_OFF_TYPE_NOT_FOUND', 'typeCode');
      if (!type.isActive) throw new WfmError('TIME_OFF_TYPE_INACTIVE', 'typeCode');
      const open = await tx.wfmTimeOffRequest.findMany({
        where: {
          userId: actor.userId,
          status: { in: OPEN },
          startDate: { lte: toDate(wanted.endDate) },
          endDate: { gte: toDate(wanted.startDate) },
        },
      });
      if (open.some((row) => spansOverlap(spanOf(row), wanted)))
        throw new WfmError('TIME_OFF_OVERLAP', 'startDate');
      const row = await tx.wfmTimeOffRequest.create({
        data: {
          id: randomUUID(),
          tenantId: actor.tenantId,
          userId: actor.userId,
          typeCode,
          startDate: toDate(wanted.startDate),
          endDate: toDate(wanted.endDate),
          startLocal: wanted.startLocal,
          endLocal: wanted.endLocal,
          note: text,
        },
      });
      return view(row, new Map());
    });
  }

  /** The requester takes back a request that is still pending or approved. */
  async cancel(actor: WfmActor, id: string, input: unknown): Promise<TimeOffRequestView> {
    const requestId = uuid(id, 'timeOffId');
    const expected = version(record(input).expectedVersion);
    return this.run(actor, async (tx) => {
      const current = await tx.wfmTimeOffRequest.findUnique({ where: { id: requestId } });
      if (!current || current.userId !== actor.userId) throw new WfmError('TIME_OFF_NOT_FOUND');
      if (!OPEN.includes(current.status as TimeOffStatus)) throw new WfmError('TIME_OFF_NOT_OPEN');
      const now = this.now();
      const changed = await tx.wfmTimeOffRequest.updateMany({
        where: { id: requestId, version: expected, status: { in: OPEN } },
        data: { status: 'CANCELLED', cancelledAt: now, updatedAt: now, version: { increment: 1 } },
      });
      if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
      return view(
        await tx.wfmTimeOffRequest.findUniqueOrThrow({ where: { id: requestId } }),
        new Map(),
      );
    });
  }

  // ───────────────────────────── deciding ─────────────────────────────

  /**
   * Requests the caller may decide: an Admin sees every team, a Supervisor the people of their own current
   * team. Anyone else gets FORBIDDEN. The caller's own requests are never listed.
   */
  listForDecision(actor: WfmActor, statusFilter?: string): Promise<TimeOffDecisionItem[]> {
    const status = statusFilter ?? 'PENDING';
    if (!['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL'].includes(status))
      throw new WfmError('INVALID_INPUT', 'status');
    return this.run(actor, async (tx) => {
      const scope = await this.decisionScope(tx, actor);
      const since = addDays(fromDate(this.now()), -30);
      const people = await tx.user.findMany({
        where: {
          id: { not: actor.userId },
          ...(scope.teamId === undefined ? {} : { teamId: scope.teamId }),
        },
        select: { id: true, displayName: true, teamId: true },
      });
      const byId = new Map(people.map((person) => [person.id, person]));
      const rows = await tx.wfmTimeOffRequest.findMany({
        where: {
          userId: { in: [...byId.keys()] },
          ...(status === 'ALL' ? {} : { status }),
          endDate: { gte: toDate(since) },
        },
        orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
        take: DECISION_LIST_MAX,
      });
      const deciders = await this.names(
        tx,
        rows.flatMap((row) => row.decidedByUserId ?? []),
      );
      const items: TimeOffDecisionItem[] = [];
      for (const row of rows) {
        const person = byId.get(row.userId)!;
        items.push({
          ...view(row, deciders),
          userName: person.displayName,
          teamId: person.teamId,
          impact: await this.impact(tx, row, person.teamId),
        });
      }
      return items;
    });
  }

  async decide(
    actor: WfmActor,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    input: unknown,
  ): Promise<TimeOffDecisionItem> {
    const requestId = uuid(id, 'timeOffId');
    const body = record(input);
    const expected = version(body.expectedVersion);
    const text = note(body.note, 'note');
    return this.run(actor, async (tx) => {
      const scope = await this.decisionScope(tx, actor);
      const current = await tx.wfmTimeOffRequest.findUnique({ where: { id: requestId } });
      if (!current) throw new WfmError('TIME_OFF_NOT_FOUND');
      if (current.userId === actor.userId) throw new WfmError('SELF_DECISION');
      const person = await tx.user.findUniqueOrThrow({
        where: { id: current.userId },
        select: { displayName: true, teamId: true },
      });
      // outside the Supervisor's team the request does not exist for them
      if (scope.teamId !== undefined && person.teamId !== scope.teamId)
        throw new WfmError('TIME_OFF_NOT_FOUND');
      if (current.status !== 'PENDING') throw new WfmError('TIME_OFF_NOT_OPEN');
      const now = this.now();
      const changed = await tx.wfmTimeOffRequest.updateMany({
        where: { id: requestId, version: expected, status: 'PENDING' },
        data: {
          status: decision,
          decidedAt: now,
          decidedByUserId: actor.userId,
          decisionNote: text,
          updatedAt: now,
          version: { increment: 1 },
        },
      });
      if (changed.count !== 1) throw new WfmError('VERSION_CONFLICT');
      const row = await tx.wfmTimeOffRequest.findUniqueOrThrow({ where: { id: requestId } });
      return {
        ...view(row, await this.names(tx, [actor.userId])),
        userName: person.displayName,
        teamId: person.teamId,
        impact: await this.impact(tx, row, person.teamId),
      };
    });
  }

  /** `teamId` undefined = every team (Admin); a Supervisor without a team decides nothing */
  private async decisionScope(tx: Tx, actor: WfmActor): Promise<{ teamId?: string }> {
    const me = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, isActive: true, teamId: true },
    });
    if (!me?.isActive) throw new WfmError('FORBIDDEN');
    if (me.role === 'ADMIN') return {};
    if (me.role === 'SUPERVISOR' && me.teamId) return { teamId: me.teamId };
    throw new WfmError('FORBIDDEN');
  }

  private async names(tx: Tx, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await tx.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, displayName: true },
    });
    return new Map(rows.map((row) => [row.id, row.displayName]));
  }

  private async impact(tx: Tx, row: Row, teamId: string | null): Promise<TimeOffImpact> {
    const wanted = spanOf(row);
    const instances = await tx.wfmShiftInstance.findMany({
      where: {
        userId: row.userId,
        dateLocal: {
          gte: toDate(addDays(wanted.startDate, -1)),
          lte: toDate(addDays(wanted.endDate, 1)),
        },
      },
      orderBy: { startUtc: 'asc' },
    });
    const sites = new Map(
      (
        await tx.site.findMany({
          where: { id: { in: [...new Set(instances.map((item) => item.siteId))] } },
          select: { id: true, name: true, timezone: true },
        })
      ).map((site) => [site.id, site]),
    );
    const publishedShifts = instances
      .filter((instance) => {
        const site = sites.get(instance.siteId)!;
        return intervalsOverlap(spanInstants(wanted, site.timezone), {
          startMs: instance.startUtc.getTime(),
          endMs: instance.endUtc.getTime(),
        });
      })
      .map((instance) => ({
        dateLocal: fromDate(instance.dateLocal),
        siteName: sites.get(instance.siteId)!.name,
        templateCode: instance.templateCode,
      }));
    let teamAlsoOff = 0;
    if (teamId) {
      const others = await tx.wfmTimeOffRequest.findMany({
        where: {
          status: 'APPROVED',
          userId: { not: row.userId },
          startDate: { lte: row.endDate },
          endDate: { gte: row.startDate },
        },
        select: { userId: true, startDate: true, endDate: true, startLocal: true, endLocal: true },
      });
      const mates = new Set(
        (
          await tx.user.findMany({
            where: { teamId, id: { in: others.map((other) => other.userId) } },
            select: { id: true },
          })
        ).map((user) => user.id),
      );
      teamAlsoOff = new Set(
        others
          .filter(
            (other) =>
              mates.has(other.userId) &&
              spansOverlap(
                {
                  startDate: fromDate(other.startDate),
                  endDate: fromDate(other.endDate),
                  startLocal: other.startLocal,
                  endLocal: other.endLocal,
                },
                wanted,
              ),
          )
          .map((other) => other.userId),
      ).size;
    }
    return { publishedShifts, teamAlsoOff };
  }
}
