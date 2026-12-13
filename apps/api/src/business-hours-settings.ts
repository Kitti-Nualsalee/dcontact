/**
 * #1201: the tenant's business-hours schedules, which flows read through the `CONDITION` node.
 *
 * Provisioning creates one schedule as a DRAFT (ADR-042 consequences): nothing reads it until an admin
 * reviews it and marks it ACTIVE here. A flow can only be published against an ACTIVE schedule, and a
 * schedule a published flow uses cannot go back to DRAFT.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { validateBusinessHours, type WeeklyWindow } from '@d-contact/flow-engine';
import { FlowError, flowUuid } from './flow-errors.js';
import type { FlowActor } from './flow-authoring.js';

type Tx = Prisma.TransactionClient;

export interface BusinessHoursView {
  id: string;
  name: string;
  timezone: string;
  weekly: WeeklyWindow[];
  status: 'DRAFT' | 'ACTIVE';
  updatedAt: string;
  /** flows whose published version reads this schedule */
  usedBy: { id: string; name: string }[];
}

async function role(tx: Tx, actor: FlowActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new FlowError('FORBIDDEN');
  return user.role;
}

async function usage(
  tx: Tx,
  tenantId: string,
): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await tx.$queryRaw<
    { schedule_id: string; flow_id: string; name: string }[]
  >(Prisma.sql`
    SELECT ref.value AS schedule_id, f.id AS flow_id, f.name
    FROM flows f
    JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.id = f.published_version_id
    CROSS JOIN LATERAL jsonb_array_elements_text(v.compiled -> 'references' -> 'businessHoursIds') ref
    WHERE f.tenant_id = ${tenantId}::uuid`);
  const used = new Map<string, { id: string; name: string }[]>();
  for (const row of rows)
    used.set(row.schedule_id, [
      ...(used.get(row.schedule_id) ?? []),
      { id: row.flow_id, name: row.name },
    ]);
  return used;
}

export class BusinessHoursSettings {
  constructor(private readonly database: PrismaClient) {}

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  async list(actor: FlowActor) {
    return this.tenant(actor.tenantId, async (tx) => {
      const current = await role(tx, actor);
      const used = await usage(tx, actor.tenantId);
      const rows = await tx.businessHours.findMany({
        where: { tenantId: actor.tenantId },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      return {
        canEdit: current === 'ADMIN',
        schedules: rows.map((row): BusinessHoursView => ({
          id: row.id,
          name: row.name,
          timezone: row.timezone,
          weekly: (Array.isArray(row.weekly) ? row.weekly : []) as unknown as WeeklyWindow[],
          status: row.status,
          updatedAt: row.updatedAt.toISOString(),
          usedBy: used.get(row.id) ?? [],
        })),
      };
    });
  }

  async save(actor: FlowActor, idValue: string, body: unknown) {
    const id = flowUuid(idValue);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const problems = validateBusinessHours({ timezone: input.timezone, weekly: input.weekly });
    if (problems.length) throw new FlowError('VALIDATION_FAILED', { field: 'weekly' });
    if (input.status !== 'DRAFT' && input.status !== 'ACTIVE')
      throw new FlowError('VALIDATION_FAILED', { field: 'status' });
    if (input.expectedUpdatedAt !== undefined && typeof input.expectedUpdatedAt !== 'string')
      throw new FlowError('VALIDATION_FAILED', { field: 'expectedUpdatedAt' });
    const name = typeof input.name === 'string' ? input.name.trim() : undefined;
    if (name !== undefined && (!name || name.length > 80))
      throw new FlowError('VALIDATION_FAILED', { field: 'name' });
    return this.tenant(actor.tenantId, async (tx) => {
      if ((await role(tx, actor)) !== 'ADMIN') throw new FlowError('FORBIDDEN');
      const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM business_hours WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid
        FOR NO KEY UPDATE`);
      if (!rows[0]) throw new FlowError('NOT_FOUND');
      const current = await tx.businessHours.findFirstOrThrow({
        where: { tenantId: actor.tenantId, id },
      });
      if (
        input.expectedUpdatedAt !== undefined &&
        input.expectedUpdatedAt !== current.updatedAt.toISOString()
      )
        throw new FlowError('REVISION_CONFLICT');
      if (input.status === 'DRAFT' && (await usage(tx, actor.tenantId)).has(id))
        throw new FlowError('VALIDATION_FAILED', { field: 'status' });
      const weekly = (input.weekly as WeeklyWindow[]).map((w) => ({
        day: w.day,
        open: w.open,
        close: w.close,
      }));
      const saved = await tx.businessHours.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name } : {}),
          timezone: input.timezone as string,
          weekly: weekly as unknown as Prisma.InputJsonArray,
          status: input.status as 'DRAFT' | 'ACTIVE',
        },
      });
      // the audit of a schedule lives with the flows that read it: there is no audit table of its own yet
      for (const flow of (await usage(tx, actor.tenantId)).get(id) ?? [])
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
            } as Prisma.InputJsonObject,
            correlationId: randomUUID(),
          },
        });
      return { id: saved.id, status: saved.status, updatedAt: saved.updatedAt.toISOString() };
    });
  }
}
