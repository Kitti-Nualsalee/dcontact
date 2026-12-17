import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import {
  inboundBlock,
  PrismaClient,
  refuseBlockedCaller,
  withTenantDatabaseTransaction,
} from '@d-contact/db';
import { addInboundBlock, readInboundBlocks, removeInboundBlock } from './inbound-blocks.js';
import { readConfigHistory } from './config-history.js';

const owner = new PrismaClient();
// The application role does not bypass RLS, as in production.
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});
after(async () => {
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

async function fixture() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Blocks',
      slug: `blocks-${tenantId.slice(0, 8)}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  const user = async (role: 'ADMIN' | 'SUPERVISOR' | 'AGENT', isActive = true) => {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        role,
        isActive,
        displayName: role,
        email: `${id}@example.test`,
        passwordHash: 'x',
      },
    });
    return { tenantId, userId: id };
  };
  return {
    tenantId,
    admin: await user('ADMIN'),
    supervisor: await user('SUPERVISOR'),
    agent: await user('AGENT'),
    formerAdmin: await user('ADMIN', false),
  };
}
const refused = (code: string) => (error: unknown) =>
  (error as { code?: string }).code === code || assert.fail(String(error));

test('#1327 the most specific rule decides, an ended rule does not, and a refused call is counted', async () => {
  const { admin, tenantId } = await fixture();
  const add = (kind: string, value: string, effect = 'BLOCK', expiresAt: string | null = null) =>
    addInboundBlock(application, admin, { kind, value, effect, reason: 'r', expiresAt }, 'c-1');
  const inTenant = <T>(work: Parameters<typeof withTenantDatabaseTransaction<T>>[2]) =>
    withTenantDatabaseTransaction(application, tenantId, work);
  const blocked = (caller: string | undefined) =>
    inTenant(async (tx) => !!(await inboundBlock(tx, tenantId, caller)));

  await add('PREFIX', '090');
  await add('PREFIX', '09012', 'ALLOW');
  await add('NUMBER', '0901299999');
  await add('NUMBER', '0811111111');
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  await add('NUMBER', '0822222222', 'BLOCK', soon);
  assert.equal(await blocked('0900000000'), true);
  assert.equal(await blocked('+66900000000'), true);
  assert.equal(await blocked('0901200000'), false);
  assert.equal(await blocked('0901299999'), true);
  assert.equal(await blocked('0811111111'), true);
  assert.equal(await blocked('0811111112'), false);
  assert.equal(await blocked('0822222222'), true);
  assert.equal(await blocked('anonymous'), false);
  assert.equal(await blocked(undefined), false);

  await owner.$executeRaw`UPDATE inbound_block_rules SET expires_at = now() - interval '1 minute' WHERE tenant_id = ${tenantId}::uuid AND value = '+66822222222'`;
  assert.equal(await blocked('0822222222'), false);
  // the ended rule makes way for a new one
  await add('NUMBER', '0822222222');
  assert.equal(await blocked('0822222222'), true);

  assert.equal(await inTenant((tx) => refuseBlockedCaller(tx, tenantId, '0811111111')), true);
  assert.equal(await inTenant((tx) => refuseBlockedCaller(tx, tenantId, '0811111111')), true);
  assert.equal(await inTenant((tx) => refuseBlockedCaller(tx, tenantId, '0901200000')), false);
  const { rules } = await readInboundBlocks(application, admin);
  const counted = rules.filter((rule) => rule.hitCount > 0);
  assert.deepEqual(
    counted.map((rule) => [rule.value, rule.hitCount, rule.lastHitAt !== null]),
    [['+66811111111', 2, true]],
  );
});

test('#1327 the Admin changes the list, the Supervisor reads it, and the history keeps both', async () => {
  const a = await fixture();
  const b = await fixture();
  const body = { kind: 'NUMBER', value: '0812345678', effect: 'BLOCK', reason: 'Prank calls' };
  const added = await addInboundBlock(application, a.admin, body, 'c-1');
  const [rule] = added.rules;
  assert.deepEqual(
    [added.canEdit, rule!.value, rule!.reason, rule!.createdBy, rule!.hitCount],
    [true, '+66812345678', 'Prank calls', 'ADMIN', 0],
  );
  await assert.rejects(
    addInboundBlock(application, a.admin, { ...body, value: '+66812345678' }, 'c-1'),
    refused('DUPLICATE'),
  );
  const read = await readInboundBlocks(application, a.supervisor);
  assert.deepEqual([read.canEdit, read.rules.length], [false, 1]);
  for (const actor of [a.supervisor, a.agent, a.formerAdmin]) {
    await assert.rejects(addInboundBlock(application, actor, body, 'c-1'), refused('FORBIDDEN'));
    await assert.rejects(
      removeInboundBlock(application, actor, rule!.id, 'c-1'),
      refused('FORBIDDEN'),
    );
  }
  await assert.rejects(readInboundBlocks(application, a.agent), refused('FORBIDDEN'));

  // another tenant neither sees nor removes it, and its own calls are not refused by it
  assert.equal((await readInboundBlocks(application, b.admin)).rules.length, 0);
  await assert.rejects(
    removeInboundBlock(application, b.admin, rule!.id, 'c-1'),
    refused('NOT_FOUND'),
  );
  await withTenantDatabaseTransaction(application, b.tenantId, async (tx) => {
    assert.equal(await inboundBlock(tx, b.tenantId, '0812345678'), undefined);
    assert.equal(await inboundBlock(tx, a.tenantId, '0812345678'), undefined);
  });

  assert.equal((await removeInboundBlock(application, a.admin, rule!.id, 'c-2')).rules.length, 0);
  const history = await readConfigHistory(application, { ...a.admin, roles: ['admin'] }, {});
  assert.deepEqual(
    history.items.map((item) => [item.action, item.object.type, item.object.name]),
    [
      ['deleted', 'inboundBlock', '+66812345678'],
      ['created', 'inboundBlock', '+66812345678'],
    ],
  );
  // a rule is not edited and the history is not rewritten, even by the application role
  for (const change of [
    (tx: Parameters<Parameters<typeof withTenantDatabaseTransaction>[2]>[0]) =>
      tx.$executeRaw`UPDATE inbound_block_rules SET value = '+66800000000'`,
    (tx: Parameters<Parameters<typeof withTenantDatabaseTransaction>[2]>[0]) =>
      tx.$executeRaw`DELETE FROM inbound_block_audit_events`,
  ])
    await assert.rejects(withTenantDatabaseTransaction(application, a.tenantId, change));
});
