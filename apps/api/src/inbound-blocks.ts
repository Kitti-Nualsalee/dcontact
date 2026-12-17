import {
  callerE164,
  Prisma,
  type PrismaClient,
  withTenantDatabaseTransaction,
} from '@d-contact/db';

/**
 * #1327 (AM8): the numbers whose calls a tenant refuses, and the exceptions to them. The Admin adds and removes rules,
 * the Supervisor reads them; `inboundBlock` of `@d-contact/db` decides for each call. A rule is never edited: removing
 * it and adding another keeps the history plain.
 */

type Tx = Prisma.TransactionClient;
export type InboundBlocksActor = { tenantId: string; userId: string };

export const INBOUND_BLOCK_LIMIT = 1000;
const REASON_MAX = 200;

export type InboundBlocksErrorCode =
  | 'VALIDATION_FAILED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  /** the prefix covers every number of the country the tenant works in */
  | 'TOO_BROAD'
  | 'DUPLICATE'
  | 'LIMIT_REACHED';
export class InboundBlocksError extends Error {
  constructor(
    readonly code: InboundBlocksErrorCode,
    readonly field?: string,
  ) {
    super(code);
  }
}

export interface InboundBlockInput {
  kind: 'NUMBER' | 'PREFIX';
  value: string;
  effect: 'BLOCK' | 'ALLOW';
  reason: string;
  expiresAt: Date | null;
}

/** the start of a number as people write it, in E.164: `090` and `+6690` are the same */
function prefixE164(digits: string): string | undefined {
  if (/^0[0-9]{0,9}$/.test(digits)) return `+66${digits.slice(1)}`;
  if (/^66[0-9]{0,10}$/.test(digits)) return `+${digits}`;
  return /^\+[1-9][0-9]{0,14}$/.test(digits) ? digits : undefined;
}

export function parseInboundBlockInput(body: unknown, now = new Date()): InboundBlockInput {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new InboundBlocksError('VALIDATION_FAILED');
  const input = body as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(
    (key) => !['kind', 'value', 'effect', 'reason', 'expiresAt'].includes(key),
  );
  if (unknownKey) throw new InboundBlocksError('VALIDATION_FAILED', unknownKey);
  const { kind, effect } = input;
  if (kind !== 'NUMBER' && kind !== 'PREFIX')
    throw new InboundBlocksError('VALIDATION_FAILED', 'kind');
  if (effect !== 'BLOCK' && effect !== 'ALLOW')
    throw new InboundBlocksError('VALIDATION_FAILED', 'effect');
  const typed = typeof input.value === 'string' ? input.value.replace(/[\s().-]/g, '') : '';
  const value = kind === 'NUMBER' ? callerE164(typed) : prefixE164(typed);
  if (!value) throw new InboundBlocksError('VALIDATION_FAILED', 'value');
  // in Thailand a prefix needs two digits after the 0 (`090`): `08` alone is every mobile. Elsewhere a whole
  // country may be blocked, but `+1` covers many countries, so at least two digits
  const broad = value.startsWith('+66') ? value.length < 5 : value.length < 3;
  if (kind === 'PREFIX' && (broad || /^\+0/.test(value)))
    throw new InboundBlocksError('TOO_BROAD', 'value');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || [...reason].length > REASON_MAX)
    throw new InboundBlocksError('VALIDATION_FAILED', 'reason');
  let expiresAt: Date | null = null;
  if (input.expiresAt !== null && input.expiresAt !== undefined) {
    expiresAt = typeof input.expiresAt === 'string' ? new Date(input.expiresAt) : new Date(NaN);
    if (!(expiresAt > now) || expiresAt.getUTCFullYear() > 2100)
      throw new InboundBlocksError('VALIDATION_FAILED', 'expiresAt');
  }
  return { kind, value, effect, reason, expiresAt };
}

async function roleOf(tx: Tx, actor: InboundBlocksActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR')
    throw new InboundBlocksError('FORBIDDEN');
  return user.role;
}

async function view(tx: Tx, tenantId: string, canEdit: boolean) {
  const rules = await tx.inboundBlockRule.findMany({
    where: { tenantId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const people = await tx.user.findMany({
    where: { tenantId, id: { in: [...new Set(rules.map((rule) => rule.createdByUserId))] } },
    select: { id: true, displayName: true },
  });
  const names = new Map(people.map(({ id, displayName }) => [id, displayName]));
  return {
    canEdit,
    limit: INBOUND_BLOCK_LIMIT,
    rules: rules.map((rule) => ({
      id: rule.id,
      kind: rule.kind,
      value: rule.value,
      effect: rule.effect,
      reason: rule.reason,
      expiresAt: rule.expiresAt?.toISOString() ?? null,
      createdAt: rule.createdAt.toISOString(),
      createdBy: names.get(rule.createdByUserId) ?? null,
      hitCount: rule.hitCount,
      lastHitAt: rule.lastHitAt?.toISOString() ?? null,
    })),
  };
}
export type InboundBlocksView = Awaited<ReturnType<typeof view>>;

const snapshot = (rule: {
  kind: string;
  value: string;
  effect: string;
  reason: string;
  expiresAt: Date | null;
}) => ({
  kind: rule.kind,
  value: rule.value,
  effect: rule.effect,
  reason: rule.reason,
  expiresAt: rule.expiresAt?.toISOString() ?? null,
});

export function readInboundBlocks(
  database: PrismaClient,
  actor: InboundBlocksActor,
): Promise<InboundBlocksView> {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) =>
    view(tx, actor.tenantId, (await roleOf(tx, actor)) === 'ADMIN'),
  );
}

/** one change of a tenant's list at a time, so the limit and the duplicates are read right */
async function lock(tx: Tx, actor: InboundBlocksActor) {
  if ((await roleOf(tx, actor)) !== 'ADMIN') throw new InboundBlocksError('FORBIDDEN');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:inbound-blocks:${actor.tenantId}`}, 0))`;
}

async function remove(
  tx: Tx,
  actor: InboundBlocksActor,
  rule: Parameters<typeof snapshot>[0] & { id: string },
  correlationId: string,
) {
  const { tenantId } = actor;
  await tx.inboundBlockRule.deleteMany({ where: { tenantId, id: rule.id } });
  await tx.inboundBlockAuditEvent.create({
    data: {
      tenantId,
      ruleId: rule.id,
      actorUserId: actor.userId,
      action: 'DELETED',
      before: snapshot(rule),
      correlationId,
    },
  });
}

export function addInboundBlock(
  database: PrismaClient,
  actor: InboundBlocksActor,
  body: unknown,
  correlationId: string,
): Promise<InboundBlocksView> {
  const input = parseInboundBlockInput(body);
  const { tenantId } = actor;
  return withTenantDatabaseTransaction(database, tenantId, async (tx) => {
    await lock(tx, actor);
    const same = await tx.inboundBlockRule.findFirst({
      where: { tenantId, kind: input.kind, value: input.value },
    });
    // a rule that has ended makes way for the new one
    if (same && same.expiresAt && same.expiresAt <= new Date())
      await remove(tx, actor, same, correlationId);
    else if (same) throw new InboundBlocksError('DUPLICATE', 'value');
    // an ended rule decides nothing and does not take a place
    const live = await tx.inboundBlockRule.count({
      where: { tenantId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    });
    if (live >= INBOUND_BLOCK_LIMIT) throw new InboundBlocksError('LIMIT_REACHED');
    const rule = await tx.inboundBlockRule.create({
      data: { tenantId, ...input, createdByUserId: actor.userId },
    });
    await tx.inboundBlockAuditEvent.create({
      data: {
        tenantId,
        ruleId: rule.id,
        actorUserId: actor.userId,
        action: 'CREATED',
        after: snapshot(rule),
        correlationId,
      },
    });
    return view(tx, tenantId, true);
  });
}

export function removeInboundBlock(
  database: PrismaClient,
  actor: InboundBlocksActor,
  ruleId: string,
  correlationId: string,
): Promise<InboundBlocksView> {
  const { tenantId } = actor;
  return withTenantDatabaseTransaction(database, tenantId, async (tx) => {
    await lock(tx, actor);
    const rule = await tx.inboundBlockRule.findFirst({ where: { tenantId, id: ruleId } });
    if (!rule) throw new InboundBlocksError('NOT_FOUND');
    await remove(tx, actor, rule, correlationId);
    return view(tx, tenantId, true);
  });
}
