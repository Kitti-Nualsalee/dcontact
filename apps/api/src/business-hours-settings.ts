/**
 * #1201, #1214: the tenant's business-hours schedules and the closures they observe.
 *
 * Flows read a schedule through the `CONDITION` node. Provisioning creates one schedule as a DRAFT
 * (ADR-042 consequences): nothing reads it until an admin reviews it and marks it ACTIVE here. A flow can
 * only be published against an ACTIVE schedule, and a schedule a published flow uses cannot go back to
 * DRAFT or be deleted.
 *
 * A closure set is a named list of closures (public holidays, a company event). A schedule observes at
 * most one set; a set that a schedule observes cannot be deleted. Every change is written to
 * `business_hours_audit_events` in the same transaction.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  businessHoursOpenState,
  validateBusinessClosure,
  validateBusinessHours,
  type WeeklyWindow,
} from '@d-contact/flow-engine';
import { closuresForEvaluation } from '@d-contact/router';
import { FlowError, flowUuid } from './flow-errors.js';
import type { FlowActor } from './flow-authoring.js';

type Tx = Prisma.TransactionClient;

export const BUSINESS_HOURS_LIMITS = Object.freeze({
  schedules: 50,
  closureSets: 20,
  closuresPerSet: 200,
  windowsPerSchedule: 42,
});
const DEFAULT_TIMEZONE = 'Asia/Bangkok';

export interface BusinessClosureView {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  /** `null` together with `endTime` = whole business days */
  startTime: string | null;
  endTime: string | null;
  recursYearly: boolean;
}

export interface BusinessClosureSetView {
  id: string;
  name: string;
  updatedAt: string;
  closures: BusinessClosureView[];
  /** schedules that observe this set */
  usedBy: { id: string; name: string }[];
}

export interface ScheduleUser {
  id: string;
  name: string;
  kind: 'FLOW' | 'QUEUE';
}

export interface BusinessHoursView {
  id: string;
  name: string;
  timezone: string;
  weekly: WeeklyWindow[];
  status: 'DRAFT' | 'ACTIVE';
  closureSetId: string | null;
  updatedAt: string;
  /** flows whose published version reads this schedule, and queues that follow it */
  usedBy: ScheduleUser[];
  /** what the schedule answers right now, whatever its status */
  open: boolean;
  /** when that answer changes next; `null` when it does not within 60 days */
  changesAt: string | null;
}

interface ClosureRow {
  id: string;
  name: string;
  startDate: Date;
  endDate: Date;
  startTime: string | null;
  endTime: string | null;
  recursYearly: boolean;
}

const dateOnly = (value: Date) => value.toISOString().slice(0, 10);

const closureView = (row: ClosureRow): BusinessClosureView => ({
  id: row.id,
  name: row.name,
  startDate: dateOnly(row.startDate),
  endDate: dateOnly(row.endDate),
  startTime: row.startTime,
  endTime: row.endTime,
  recursYearly: row.recursYearly,
});

const weeklyOf = (value: unknown) => (Array.isArray(value) ? value : []) as WeeklyWindow[];

async function reader(tx: Tx, actor: FlowActor) {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true, teamId: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new FlowError('FORBIDDEN');
  return { role: user.role, teamId: user.teamId };
}

async function admin(tx: Tx, actor: FlowActor): Promise<void> {
  if ((await reader(tx, actor)).role !== 'ADMIN') throw new FlowError('FORBIDDEN');
}

/** `teamId` leaves out the queues of other teams, which a Supervisor does not see in the voice catalog either. */
async function usage(
  tx: Tx,
  tenantId: string,
  teamId?: string | null,
): Promise<Map<string, ScheduleUser[]>> {
  const rows = await tx.$queryRaw<(ScheduleUser & { schedule_id: string })[]>(Prisma.sql`
    SELECT ref.value AS schedule_id, f.id, f.name, 'FLOW' AS kind
    FROM flows f
    JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.id = f.published_version_id
    CROSS JOIN LATERAL jsonb_array_elements_text(v.compiled -> 'references' -> 'businessHoursIds') ref
    WHERE f.tenant_id = ${tenantId}::uuid
    UNION ALL
    SELECT p.business_hours_id::text, q.id, q.name, 'QUEUE'
    FROM voice_managed_queue_policies p
    JOIN queues q ON q.tenant_id = p.tenant_id AND q.id = p.queue_id
    WHERE p.tenant_id = ${tenantId}::uuid AND p.business_hours_id IS NOT NULL
      AND (${teamId === undefined} OR q.team_id = ${teamId ?? null}::uuid)
    ORDER BY kind, name, id`);
  const used = new Map<string, ScheduleUser[]>();
  for (const row of rows)
    used.set(row.schedule_id, [
      ...(used.get(row.schedule_id) ?? []),
      { id: row.id, name: row.name, kind: row.kind },
    ]);
  return used;
}

function record(body: unknown): Record<string, unknown> {
  return (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
}

function nameOf(value: unknown, field = 'name'): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 80) throw new FlowError('VALIDATION_FAILED', { field });
  return name;
}

function expectedOf(input: Record<string, unknown>): string | undefined {
  if (input.expectedUpdatedAt === undefined) return undefined;
  if (typeof input.expectedUpdatedAt !== 'string')
    throw new FlowError('VALIDATION_FAILED', { field: 'expectedUpdatedAt' });
  return input.expectedUpdatedAt;
}

function weeklyInput(input: Record<string, unknown>): WeeklyWindow[] {
  const problems = validateBusinessHours({ timezone: input.timezone, weekly: input.weekly });
  if (problems.length) {
    const timezone = problems.some((problem) => problem.startsWith('timezone'));
    throw new FlowError('VALIDATION_FAILED', { field: timezone ? 'timezone' : 'weekly' });
  }
  const weekly = input.weekly as WeeklyWindow[];
  if (weekly.length > BUSINESS_HOURS_LIMITS.windowsPerSchedule)
    throw new FlowError('VALIDATION_FAILED', { field: 'weekly' });
  return weekly.map((w) => ({ day: w.day, open: w.open, close: w.close }));
}

function statusInput(value: unknown): 'DRAFT' | 'ACTIVE' {
  if (value !== 'DRAFT' && value !== 'ACTIVE')
    throw new FlowError('VALIDATION_FAILED', { field: 'status' });
  return value;
}

/** `undefined` = leave as it is, `null` = observe no closures */
function closureSetInput(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string')
    throw new FlowError('VALIDATION_FAILED', { field: 'closureSetId' });
  try {
    return flowUuid(value);
  } catch {
    throw new FlowError('VALIDATION_FAILED', { field: 'closureSetId' });
  }
}

interface ClosureInput {
  name: string;
  startDate: string;
  endDate: string;
  startTime: string | null;
  endTime: string | null;
  recursYearly: boolean;
}

function closuresInput(value: unknown): ClosureInput[] {
  if (!Array.isArray(value) || value.length > BUSINESS_HOURS_LIMITS.closuresPerSet)
    throw new FlowError('VALIDATION_FAILED', { field: 'closures' });
  return value.map((item, index) => {
    const field = `closures.${index}`;
    const input = record(item);
    const timed = input.startTime != null || input.endTime != null;
    const closure = {
      startDate: input.startDate,
      endDate: input.endDate,
      ...(timed ? { startTime: input.startTime, endTime: input.endTime } : {}),
      ...(input.recursYearly !== undefined ? { recursYearly: input.recursYearly } : {}),
    };
    if (validateBusinessClosure(closure).length)
      throw new FlowError('VALIDATION_FAILED', { field });
    return {
      name: nameOf(input.name, field),
      startDate: input.startDate as string,
      endDate: input.endDate as string,
      startTime: timed ? (input.startTime as string) : null,
      endTime: timed ? (input.endTime as string) : null,
      recursYearly: input.recursYearly === true,
    };
  });
}

const closureRows = (tenantId: string, setId: string, closures: readonly ClosureInput[]) =>
  closures.map((closure) => ({
    tenantId,
    setId,
    name: closure.name,
    startDate: new Date(`${closure.startDate}T00:00:00Z`),
    endDate: new Date(`${closure.endDate}T00:00:00Z`),
    startTime: closure.startTime,
    endTime: closure.endTime,
    recursYearly: closure.recursYearly,
  }));

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === 'P2003' || error.code === 'P2014')
  );
}

type AuditAction =
  | 'SCHEDULE_CREATED'
  | 'SCHEDULE_UPDATED'
  | 'SCHEDULE_DELETED'
  | 'CLOSURE_SET_CREATED'
  | 'CLOSURE_SET_UPDATED'
  | 'CLOSURE_SET_DELETED';

async function audit(
  tx: Tx,
  actor: FlowActor,
  action: AuditAction,
  targetId: string,
  before: Prisma.InputJsonObject | null,
  after: Prisma.InputJsonObject | null,
  correlationId: string = randomUUID(),
): Promise<void> {
  await tx.businessHoursAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action,
      targetType: action.startsWith('SCHEDULE') ? 'SCHEDULE' : 'CLOSURE_SET',
      targetId,
      before: before ?? Prisma.JsonNull,
      after: after ?? Prisma.JsonNull,
      correlationId,
    },
  });
}

const scheduleSnapshot = (row: {
  name: string;
  timezone: string;
  weekly: unknown;
  status: string;
  closureSetId: string | null;
}): Prisma.InputJsonObject => ({
  name: row.name,
  timezone: row.timezone,
  weekly: weeklyOf(row.weekly) as unknown as Prisma.InputJsonArray,
  status: row.status,
  closureSetId: row.closureSetId,
});

const closureSetSnapshot = (
  name: string,
  closures: readonly Omit<BusinessClosureView, 'id'>[],
): Prisma.InputJsonObject => ({
  name,
  closures: closures.map((closure) => ({
    name: closure.name,
    startDate: closure.startDate,
    endDate: closure.endDate,
    startTime: closure.startTime,
    endTime: closure.endTime,
    recursYearly: closure.recursYearly,
  })),
});

export class BusinessHoursSettings {
  constructor(
    private readonly database: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  async list(actor: FlowActor) {
    const { current, used, rows, sets, settings } = await this.tenant(
      actor.tenantId,
      async (tx) => {
        const { role: current, teamId } = await reader(tx, actor);
        const used = await usage(tx, actor.tenantId, current === 'SUPERVISOR' ? teamId : undefined);
        const [rows, sets, settings] = await Promise.all([
          tx.businessHours.findMany({
            where: { tenantId: actor.tenantId },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
          }),
          tx.businessClosureSet.findMany({
            where: { tenantId: actor.tenantId },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            include: { closures: { orderBy: [{ startDate: 'asc' }, { id: 'asc' }] } },
          }),
          tx.tenantSettings.findFirst({
            where: { tenantId: actor.tenantId },
            select: { timezone: true },
          }),
        ]);
        return { current, used, rows, sets, settings };
      },
    );
    // worked out after the transaction ends, once per distinct schedule: it holds no connection while it runs
    const now = this.now();
    const setById = new Map(sets.map((set) => [set.id, set]));
    const states = new Map<string, { open: boolean; changesAt: Date | null }>();
    const stateOf = (timezone: string, weekly: WeeklyWindow[], closureSetId: string | null) => {
      const key = JSON.stringify([timezone, weekly, closureSetId]);
      let found = states.get(key);
      if (!found) {
        const closures = closuresForEvaluation(
          (closureSetId && setById.get(closureSetId)?.closures) || [],
        );
        // a stored schedule that fails validation (edited outside the API) is shown as closed
        found =
          validateBusinessHours({ timezone, weekly, closures }).length === 0
            ? businessHoursOpenState({ timezone, weekly, closures }, now)
            : { open: false, changesAt: null };
        states.set(key, found);
      }
      return found;
    };
    return {
      canEdit: current === 'ADMIN',
      defaultTimezone: settings?.timezone ?? DEFAULT_TIMEZONE,
      limits: BUSINESS_HOURS_LIMITS,
      schedules: rows.map((row): BusinessHoursView => {
        const weekly = weeklyOf(row.weekly);
        const state = stateOf(row.timezone, weekly, row.closureSetId);
        return {
          id: row.id,
          name: row.name,
          timezone: row.timezone,
          weekly,
          status: row.status,
          closureSetId: row.closureSetId,
          updatedAt: row.updatedAt.toISOString(),
          usedBy: used.get(row.id) ?? [],
          open: state.open,
          changesAt: state.changesAt?.toISOString() ?? null,
        };
      }),
      closureSets: sets.map((set): BusinessClosureSetView => ({
        id: set.id,
        name: set.name,
        updatedAt: set.updatedAt.toISOString(),
        closures: set.closures.map(closureView),
        usedBy: rows
          .filter((row) => row.closureSetId === set.id)
          .map((row) => ({ id: row.id, name: row.name })),
      })),
    };
  }

  private async closureSetExists(tx: Tx, tenantId: string, id: string): Promise<void> {
    const found = await tx.businessClosureSet.findFirst({
      where: { tenantId, id },
      select: { id: true },
    });
    if (!found) throw new FlowError('VALIDATION_FAILED', { field: 'closureSetId' });
  }

  async create(actor: FlowActor, body: unknown) {
    const input = record(body);
    const name = nameOf(input.name);
    const weekly = weeklyInput(input);
    const status = statusInput(input.status ?? 'DRAFT');
    const closureSetId = closureSetInput(input.closureSetId) ?? null;
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await admin(tx, actor);
        // one writer at a time per tenant keeps the limit exact
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`business-hours:${actor.tenantId}`}, 0))`,
        );
        if (
          (await tx.businessHours.count({ where: { tenantId: actor.tenantId } })) >=
          BUSINESS_HOURS_LIMITS.schedules
        )
          throw new FlowError('LIMIT_REACHED');
        if (closureSetId) await this.closureSetExists(tx, actor.tenantId, closureSetId);
        const saved = await tx.businessHours.create({
          data: {
            id: randomUUID(),
            tenantId: actor.tenantId,
            name,
            timezone: input.timezone as string,
            weekly: weekly as unknown as Prisma.InputJsonArray,
            status,
            closureSetId,
          },
        });
        await audit(tx, actor, 'SCHEDULE_CREATED', saved.id, null, scheduleSnapshot(saved));
        return { id: saved.id, status: saved.status, updatedAt: saved.updatedAt.toISOString() };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new FlowError('NAME_TAKEN');
      // the closure set was deleted while this schedule was being written
      if (isForeignKeyViolation(error))
        throw new FlowError('VALIDATION_FAILED', { field: 'closureSetId' });
      throw error;
    }
  }

  async save(actor: FlowActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const input = record(body);
    const weekly = weeklyInput(input);
    const status = statusInput(input.status);
    const expected = expectedOf(input);
    const name = input.name === undefined ? undefined : nameOf(input.name);
    const closureSetId = closureSetInput(input.closureSetId);
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await admin(tx, actor);
        const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM business_hours WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid
          FOR NO KEY UPDATE`);
        if (!rows[0]) throw new FlowError('NOT_FOUND');
        const current = await tx.businessHours.findFirstOrThrow({
          where: { tenantId: actor.tenantId, id },
        });
        if (expected !== undefined && expected !== current.updatedAt.toISOString())
          throw new FlowError('REVISION_CONFLICT');
        const users = (await usage(tx, actor.tenantId)).get(id) ?? [];
        const flows = users.filter((user) => user.kind === 'FLOW');
        if (status === 'DRAFT' && users.length)
          throw new FlowError('VALIDATION_FAILED', { field: 'status' });
        if (closureSetId) await this.closureSetExists(tx, actor.tenantId, closureSetId);
        const saved = await tx.businessHours.update({
          where: { id },
          data: {
            ...(name !== undefined ? { name } : {}),
            timezone: input.timezone as string,
            weekly: weekly as unknown as Prisma.InputJsonArray,
            status,
            ...(closureSetId !== undefined ? { closureSetId } : {}),
          },
        });
        // one change, one correlation id in both histories
        const correlationId = randomUUID();
        await audit(
          tx,
          actor,
          'SCHEDULE_UPDATED',
          id,
          scheduleSnapshot(current),
          scheduleSnapshot(saved),
          correlationId,
        );
        // a flow's own history also shows that a schedule it reads changed
        for (const flow of flows)
          await tx.flowAuditEvent.create({
            data: {
              tenantId: actor.tenantId,
              flowId: flow.id,
              actorUserId: actor.userId,
              action: 'UPDATED',
              detail: {
                businessHoursId: id,
                timezone: saved.timezone,
                weekly,
                closureSetId: saved.closureSetId,
              } as unknown as Prisma.InputJsonObject,
              correlationId,
            },
          });
        return { id: saved.id, status: saved.status, updatedAt: saved.updatedAt.toISOString() };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new FlowError('NAME_TAKEN');
      if (isForeignKeyViolation(error))
        throw new FlowError('VALIDATION_FAILED', { field: 'closureSetId' });
      throw error;
    }
  }

  async remove(actor: FlowActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const expected = expectedOf(record(body));
    return this.tenant(actor.tenantId, async (tx) => {
      await admin(tx, actor);
      // FOR UPDATE waits for a publish that is reading this schedule (it holds FOR SHARE)
      const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM business_hours WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid
        FOR UPDATE`);
      if (!rows[0]) throw new FlowError('NOT_FOUND');
      const current = await tx.businessHours.findFirstOrThrow({
        where: { tenantId: actor.tenantId, id },
      });
      if (expected !== undefined && expected !== current.updatedAt.toISOString())
        throw new FlowError('REVISION_CONFLICT');
      if ((await usage(tx, actor.tenantId)).has(id)) throw new FlowError('IN_USE');
      // a queue that starts to follow the schedule meanwhile waits for this lock, then finds it gone
      await tx.businessHours.delete({ where: { id } });
      await audit(tx, actor, 'SCHEDULE_DELETED', id, scheduleSnapshot(current), null);
      return { id };
    });
  }

  async createClosureSet(actor: FlowActor, body: unknown) {
    const input = record(body);
    const name = nameOf(input.name);
    const closures = closuresInput(input.closures ?? []);
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await admin(tx, actor);
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`business-closures:${actor.tenantId}`}, 0))`,
        );
        if (
          (await tx.businessClosureSet.count({ where: { tenantId: actor.tenantId } })) >=
          BUSINESS_HOURS_LIMITS.closureSets
        )
          throw new FlowError('LIMIT_REACHED');
        const saved = await tx.businessClosureSet.create({
          data: { tenantId: actor.tenantId, name, updatedAt: this.now() },
        });
        if (closures.length)
          await tx.businessClosure.createMany({
            data: closureRows(actor.tenantId, saved.id, closures),
          });
        await audit(
          tx,
          actor,
          'CLOSURE_SET_CREATED',
          saved.id,
          null,
          closureSetSnapshot(name, closures),
        );
        return { id: saved.id, updatedAt: saved.updatedAt.toISOString() };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new FlowError('NAME_TAKEN');
      throw error;
    }
  }

  async saveClosureSet(actor: FlowActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const input = record(body);
    const name = nameOf(input.name);
    const closures = closuresInput(input.closures);
    const expected = expectedOf(input);
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await admin(tx, actor);
        const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM business_closure_sets
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`);
        if (!rows[0]) throw new FlowError('NOT_FOUND');
        const current = await tx.businessClosureSet.findFirstOrThrow({
          where: { tenantId: actor.tenantId, id },
          include: { closures: { orderBy: [{ startDate: 'asc' }, { id: 'asc' }] } },
        });
        if (expected !== undefined && expected !== current.updatedAt.toISOString())
          throw new FlowError('REVISION_CONFLICT');
        // the token must change even when two saves land in the same millisecond
        const updatedAt = new Date(Math.max(this.now().getTime(), current.updatedAt.getTime() + 1));
        const saved = await tx.businessClosureSet.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id } },
          data: { name, updatedAt },
        });
        await tx.businessClosure.deleteMany({ where: { tenantId: actor.tenantId, setId: id } });
        if (closures.length)
          await tx.businessClosure.createMany({ data: closureRows(actor.tenantId, id, closures) });
        const correlationId = randomUUID();
        await audit(
          tx,
          actor,
          'CLOSURE_SET_UPDATED',
          id,
          closureSetSnapshot(current.name, current.closures.map(closureView)),
          closureSetSnapshot(name, closures),
          correlationId,
        );
        // closures change what a published flow answers, so its own history shows the change too
        const observers = await tx.businessHours.findMany({
          where: { tenantId: actor.tenantId, closureSetId: id },
          select: { id: true },
        });
        if (observers.length) {
          const used = await usage(tx, actor.tenantId);
          const flows = new Map<string, string[]>();
          for (const schedule of observers)
            for (const flow of (used.get(schedule.id) ?? []).filter((user) => user.kind === 'FLOW'))
              flows.set(flow.id, [...(flows.get(flow.id) ?? []), schedule.id]);
          for (const [flowId, businessHoursIds] of flows)
            await tx.flowAuditEvent.create({
              data: {
                tenantId: actor.tenantId,
                flowId,
                actorUserId: actor.userId,
                action: 'UPDATED',
                detail: { closureSetId: id, businessHoursIds },
                correlationId,
              },
            });
        }
        return { id: saved.id, updatedAt: saved.updatedAt.toISOString() };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new FlowError('NAME_TAKEN');
      throw error;
    }
  }

  async removeClosureSet(actor: FlowActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const expected = expectedOf(record(body));
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await admin(tx, actor);
        const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM business_closure_sets
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`);
        if (!rows[0]) throw new FlowError('NOT_FOUND');
        const current = await tx.businessClosureSet.findFirstOrThrow({
          where: { tenantId: actor.tenantId, id },
          include: { closures: { orderBy: [{ startDate: 'asc' }, { id: 'asc' }] } },
        });
        if (expected !== undefined && expected !== current.updatedAt.toISOString())
          throw new FlowError('REVISION_CONFLICT');
        if (
          await tx.businessHours.findFirst({
            where: { tenantId: actor.tenantId, closureSetId: id },
            select: { id: true },
          })
        )
          throw new FlowError('IN_USE');
        await tx.businessClosureSet.delete({
          where: { tenantId_id: { tenantId: actor.tenantId, id } },
        });
        await audit(
          tx,
          actor,
          'CLOSURE_SET_DELETED',
          id,
          closureSetSnapshot(current.name, current.closures.map(closureView)),
          null,
        );
        return { id };
      });
    } catch (error) {
      // a schedule started observing the set while it was being deleted
      if (isForeignKeyViolation(error)) throw new FlowError('IN_USE');
      throw error;
    }
  }
}
