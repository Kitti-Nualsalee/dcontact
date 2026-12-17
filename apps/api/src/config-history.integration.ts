import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@d-contact/db';
import { readConfigHistory } from './config-history.js';
import { CONFIG_HISTORY_MODULES } from './config-history-sources.js';
import { createDisposition, updateDisposition } from './dispositions.js';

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

const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second));

async function fixture() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'History',
      slug: `hist-${tenantId.slice(0, 8)}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Service' } });
  const user = async (role: 'ADMIN' | 'SUPERVISOR' | 'AGENT', displayName: string) => {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role,
        displayName,
        email: `${id}@example.test`,
        passwordHash: 'x',
      },
    });
    return { tenantId, userId: id, roles: [role.toLowerCase()] };
  };
  const admin = await user('ADMIN', 'Ada Admin');
  const agent = await user('AGENT', 'Gail Agent');
  const queueId = randomUUID();
  await owner.queue.create({
    data: { id: queueId, tenantId, name: 'Billing now', channels: ['VOICE'] },
  });
  // the three changes of the acceptance: a queue, an invitation and a channel
  await owner.queueAuditEvent.create({
    data: {
      tenantId,
      queueId,
      actorUserId: admin.userId,
      action: 'QUEUE_DISABLED',
      createdAt: at(1),
      details: {
        reason: 'Holiday',
        commandId: randomUUID(),
        before: { isActive: true },
        after: { isActive: false },
      },
    },
  });
  for (const [outcome, commandId, second] of [
    ['ACCEPTED', randomUUID(), 2],
    ['REJECTED', randomUUID(), 2],
    ['SUCCEEDED', null, 2],
  ] as const)
    await owner.$executeRaw`INSERT INTO voice_config_audit(id,tenant_id,actor_user_id,resource_id,command_id,action,outcome,reason_code,correlation_id,created_at)
      VALUES(${randomUUID()}::uuid,${tenantId}::uuid,${admin.userId}::uuid,${agent.userId}::uuid,${commandId}::uuid,'CREATE_TENANT_USER',${outcome},'X','c',${at(second)})`;
  const channelId = randomUUID();
  await owner.lineChannel.create({ data: { tenantId, id: channelId, displayName: 'Shop 2' } });
  await owner.lineChannelAuditEvent.create({
    data: {
      tenantId,
      channelId,
      actorUserId: admin.userId,
      action: 'UPDATED',
      changedKeys: ['accessToken', 'displayName'],
      before: { displayName: 'Shop', accessTokenHint: 'OLDHINT' },
      after: { displayName: 'Shop 2', accessTokenHint: 'NEWHINT' },
      correlationId: 'c',
      occurredAt: at(3),
    },
  });
  return { tenantId, admin, agent, queueId, user };
}

test('a queue, an invitation and a channel are on one page, newest first, without secrets', async () => {
  const { admin, agent, queueId } = await fixture();
  const page = await readConfigHistory(application, admin, {});
  assert.deepEqual(
    page.items.map(({ module, action, object, at }) => [
      module,
      action,
      object.type,
      object.name,
      at,
    ]),
    [
      ['channels', 'updated', 'lineChannel', 'Shop 2', '2026-12-01T00:00:03.000000Z'],
      ['people', 'invited', 'user', 'Gail Agent', '2026-12-01T00:00:02.000000Z'],
      ['routing', 'disabled', 'queue', 'Billing now', '2026-12-01T00:00:01.000000Z'],
    ],
  );
  assert.deepEqual(page.items[0]!.changes, [
    { field: 'accessToken' },
    { field: 'displayName', before: 'Shop', after: 'Shop 2' },
  ]);
  assert.deepEqual(page.items[2]!.changes, [{ field: 'isActive', before: true, after: false }]);
  assert.equal(page.items[2]!.reason, 'Holiday');
  assert.equal(page.items[0]!.actor.name, 'Ada Admin');
  assert.doesNotMatch(JSON.stringify(page), /HINT/);
  assert.deepEqual(page.actors, [{ id: admin.userId, name: 'Ada Admin' }]);
  assert.equal(page.nextCursor, null);

  const only = async (query: Record<string, string>) =>
    (await readConfigHistory(application, admin, query)).items.map((item) => item.module);
  assert.deepEqual(await only({ module: 'people' }), ['people']);
  assert.deepEqual(await only({ objectId: queueId }), ['routing']);
  assert.deepEqual(await only({ actorId: agent.userId }), []);
  // from is included, to is not
  assert.deepEqual(await only({ from: at(2).toISOString(), to: at(3).toISOString() }), ['people']);
});

test('pages neither repeat nor skip changes of the same moment', async () => {
  const { tenantId, admin, queueId } = await fixture();
  for (let index = 0; index < 7; index += 1)
    await owner.queueAuditEvent.create({
      data: {
        tenantId,
        queueId,
        actorUserId: admin.userId,
        action: 'QUEUE_ENABLED',
        createdAt: at(3),
        details: {},
      },
    });
  const seen: string[] = [];
  let cursor: string | null = '';
  while (cursor !== null) {
    const page = await readConfigHistory(application, admin, { limit: '2', cursor });
    assert.ok(page.items.length <= 2);
    seen.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor;
  }
  assert.equal(seen.length, 10);
  assert.equal(new Set(seen).size, 10);
});

test('a change made through a module is there at once, with its values', async () => {
  const { admin } = await fixture();
  const input = { nameTh: 'A', nameEn: 'A', category: null, outcomeKind: 'CUSTOMER_ASSISTED' };
  const created = await createDisposition(application, admin, { ...input, code: 'AA' }, 'c');
  await updateDisposition(
    application,
    admin,
    created.id,
    { ...input, nameEn: 'B', enabled: true, expectedUpdatedAt: created.updatedAt },
    'c',
  );
  const { items } = await readConfigHistory(application, admin, { module: 'dispositions' });
  const updated = items.find((item) => item.action === 'updated' && item.object.id === created.id);
  assert.deepEqual(updated?.changes, [{ field: 'nameEn', before: 'A', after: 'B' }]);
});

test('only an active Admin or compliance of the same tenant reads it', async () => {
  const { admin, agent, user, tenantId } = await fixture();
  const forbidden = (error: unknown) => error instanceof HttpException && error.getStatus() === 403;
  // the role in the token is not enough: the database decides
  await assert.rejects(
    readConfigHistory(application, { ...agent, roles: ['admin'] }, {}),
    forbidden,
  );
  await assert.rejects(
    readConfigHistory(application, await user('SUPERVISOR', 'S'), {}),
    forbidden,
  );
  await owner.user.update({ where: { id: admin.userId }, data: { isActive: false } });
  await assert.rejects(readConfigHistory(application, admin, {}), forbidden);
  const compliance = { tenantId, userId: randomUUID(), roles: ['compliance'] };
  assert.equal((await readConfigHistory(application, compliance, {})).items.length, 3);

  const other = await fixture();
  const { items } = await readConfigHistory(application, other.admin, {});
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => item.actor.id === other.admin.userId));
});

test('the SQL of every source fits its table', async () => {
  const { admin } = await fixture();
  for (const module of CONFIG_HISTORY_MODULES)
    await readConfigHistory(application, admin, {
      module,
      actorId: admin.userId,
      from: at(0).toISOString(),
    });
});

test('a change the worker refused says so; a save that changed nothing is not listed', async () => {
  const { tenantId, admin, agent, queueId } = await fixture();
  const people = (commandId: string | null, outcome: string, second: number) =>
    owner.$executeRaw`INSERT INTO voice_config_audit(id,tenant_id,actor_user_id,resource_id,command_id,action,outcome,reason_code,correlation_id,created_at)
      VALUES(${randomUUID()}::uuid,${tenantId}::uuid,${admin.userId}::uuid,${agent.userId}::uuid,${commandId}::uuid,'DISABLE_TENANT_USER',${outcome},'X','c',${at(second)})`;
  await people(randomUUID(), 'ACCEPTED', 10);
  await people(null, 'ACTION_REQUIRED', 11);
  await people(null, 'REJECTED', 12);
  const queue = (details: object, second: number) =>
    owner.queueAuditEvent.create({
      data: {
        tenantId,
        queueId,
        actorUserId: admin.userId,
        action: 'QUEUE_UPDATED',
        createdAt: at(second),
        details,
      },
    });
  await queue({ before: { priority: 1 }, after: { priority: 1 } }, 13);
  await queue({ requiredSkills: [{ skillId: 'x', minLevel: 3 }] }, 14);
  await queue({ changed: 'qmPolicy', after: { id: queueId, autoQmEnabled: true } }, 15);

  const { items } = await readConfigHistory(application, admin, { from: at(10).toISOString() });
  assert.deepEqual(
    items.map(({ action, changes }) => [action, changes]),
    [
      ['updated', [{ field: 'qmPolicy' }]],
      ['updated', [{ field: 'requiredSkills' }]],
      ['disableFailed', []],
      ['disabled', []],
    ],
  );
});

test('someone who is no Admin any more can still be picked', async () => {
  const { admin, user } = await fixture();
  await owner.user.update({ where: { id: admin.userId }, data: { role: 'AGENT' } });
  const { actors } = await readConfigHistory(application, await user('ADMIN', 'Zoe'), {});
  assert.deepEqual(
    actors?.map(({ name }) => name),
    ['Ada Admin', 'Zoe'],
  );
});
