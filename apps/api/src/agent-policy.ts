import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';

/**
 * #1325 (AM4): the work rules that hold for every Agent of a tenant. The Admin sets them, the Supervisor reads them,
 * the Router follows them. Until the first save the tenant has the defaults and `revision: 0`.
 */

type Tx = Prisma.TransactionClient;
export type AgentPolicyActor = { tenantId: string; userId: string };

export const MISSED_OFFER_LIMIT_MAX = 10;

export interface AgentPolicy {
  /** offers in a row an Agent may miss before the system sets them Not Ready; null = never */
  missedOfferLimit: number | null;
  /** #1329 false = an Agent may go Not Ready without choosing a reason */
  notReadyReasonRequired: boolean;
}
const DEFAULTS: AgentPolicy = Object.freeze({
  missedOfferLimit: null,
  notReadyReasonRequired: true,
});
const KEYS = ['missedOfferLimit', 'notReadyReasonRequired'] as const;

export type AgentPolicyErrorCode = 'VALIDATION_FAILED' | 'FORBIDDEN' | 'REVISION_CONFLICT';
export class AgentPolicyError extends Error {
  constructor(
    readonly code: AgentPolicyErrorCode,
    readonly field?: string,
  ) {
    super(code);
  }
}

/** `notReadyReasonRequired` absent = a client that predates it: the saved value stays */
export function parseAgentPolicyInput(body: unknown): {
  expectedRevision: number;
  policy: Omit<AgentPolicy, 'notReadyReasonRequired'> & { notReadyReasonRequired?: boolean };
} {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new AgentPolicyError('VALIDATION_FAILED');
  const input = body as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(
    (key) => key !== 'expectedRevision' && !(KEYS as readonly string[]).includes(key),
  );
  if (unknownKey) throw new AgentPolicyError('VALIDATION_FAILED', unknownKey);
  const whole = (field: string, min: number, max: number) => {
    const value = input[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      throw new AgentPolicyError('VALIDATION_FAILED', field);
    return value;
  };
  return {
    expectedRevision: whole('expectedRevision', 0, 2_147_483_647),
    policy: {
      missedOfferLimit:
        input.missedOfferLimit === null
          ? null
          : whole('missedOfferLimit', 1, MISSED_OFFER_LIMIT_MAX),
      ...(input.notReadyReasonRequired === undefined
        ? {}
        : typeof input.notReadyReasonRequired === 'boolean'
          ? { notReadyReasonRequired: input.notReadyReasonRequired }
          : (() => {
              throw new AgentPolicyError('VALIDATION_FAILED', 'notReadyReasonRequired');
            })()),
    },
  };
}

async function roleOf(tx: Tx, actor: AgentPolicyActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR')
    throw new AgentPolicyError('FORBIDDEN');
  return user.role;
}

function policyOf(
  row: { missedOfferLimit: number | null; notReadyReasonRequired: boolean } | null,
): AgentPolicy {
  return row
    ? { missedOfferLimit: row.missedOfferLimit, notReadyReasonRequired: row.notReadyReasonRequired }
    : { ...DEFAULTS };
}

/** #1329 whether an Agent of the tenant must choose a reason to go Not Ready */
export async function notReadyReasonRequired(tx: Tx, tenantId: string): Promise<boolean> {
  const row = await tx.tenantAgentPolicy.findUnique({
    where: { tenantId },
    select: { notReadyReasonRequired: true },
  });
  return row?.notReadyReasonRequired ?? DEFAULTS.notReadyReasonRequired;
}

async function view(tx: Tx, tenantId: string, canEdit: boolean) {
  const row = await tx.tenantAgentPolicy.findUnique({ where: { tenantId } });
  const by = row?.updatedByUserId
    ? await tx.user.findFirst({
        where: { tenantId, id: row.updatedByUserId },
        select: { displayName: true },
      })
    : null;
  return {
    canEdit,
    policy: {
      revision: row?.revision ?? 0,
      ...policyOf(row),
    },
    lastSaved: row ? { at: row.updatedAt.toISOString(), byName: by?.displayName ?? null } : null,
  };
}
export type AgentPolicyView = Awaited<ReturnType<typeof view>>;

export function readAgentPolicy(
  database: PrismaClient,
  actor: AgentPolicyActor,
): Promise<AgentPolicyView> {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) =>
    view(tx, actor.tenantId, (await roleOf(tx, actor)) === 'ADMIN'),
  );
}

export function saveAgentPolicy(
  database: PrismaClient,
  actor: AgentPolicyActor,
  body: unknown,
  correlationId: string,
): Promise<AgentPolicyView> {
  const { expectedRevision, policy: asked } = parseAgentPolicyInput(body);
  const { tenantId } = actor;
  return withTenantDatabaseTransaction(database, tenantId, async (tx) => {
    if ((await roleOf(tx, actor)) !== 'ADMIN') throw new AgentPolicyError('FORBIDDEN');
    // the first save has no row to lock
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:agent-policy:${tenantId}`}, 0))`,
    );
    const current = await tx.tenantAgentPolicy.findUnique({ where: { tenantId } });
    if ((current?.revision ?? 0) !== expectedRevision)
      throw new AgentPolicyError('REVISION_CONFLICT');
    const before = policyOf(current);
    const policy: AgentPolicy = {
      ...asked,
      notReadyReasonRequired: asked.notReadyReasonRequired ?? before.notReadyReasonRequired,
    };
    const changedKeys = KEYS.filter((key) => before[key] !== policy[key]);
    if (changedKeys.length) {
      const data = { ...policy, updatedByUserId: actor.userId, updatedAt: new Date() };
      if (current)
        await tx.tenantAgentPolicy.update({
          where: { tenantId },
          data: { ...data, revision: current.revision + 1 },
        });
      else await tx.tenantAgentPolicy.create({ data: { tenantId, ...data } });
      await tx.tenantAgentPolicyAuditEvent.create({
        data: {
          tenantId,
          actorUserId: actor.userId,
          changedKeys: [...changedKeys],
          before: { ...before },
          after: { ...policy },
          correlationId,
        },
      });
    }
    return view(tx, tenantId, true);
  });
}
