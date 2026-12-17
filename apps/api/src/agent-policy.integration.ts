import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { readAgentPolicy, saveAgentPolicy } from './agent-policy.js';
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
      name: 'Rules',
      slug: `rules-${tenantId.slice(0, 8)}`,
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

test('#1325 the Admin sets the limit, the Supervisor reads it, and every change is in the history', async () => {
  const a = await fixture();
  const b = await fixture();
  const save = (actor: typeof a.admin, expectedRevision: number, missedOfferLimit: number | null) =>
    saveAgentPolicy(application, actor, { expectedRevision, missedOfferLimit }, 'c-1');

  assert.deepEqual(await readAgentPolicy(application, a.admin), {
    canEdit: true,
    policy: { revision: 0, missedOfferLimit: null, notReadyReasonRequired: true },
    lastSaved: null,
  });
  // saving what is already there writes nothing
  assert.equal((await save(a.admin, 0, null)).policy.revision, 0);
  const saved = await save(a.admin, 0, 2);
  assert.deepEqual(saved.policy, {
    revision: 1,
    missedOfferLimit: 2,
    notReadyReasonRequired: true,
  });
  assert.equal(saved.lastSaved?.byName, 'ADMIN');
  await assert.rejects(save(a.admin, 0, 3), refused('REVISION_CONFLICT'));
  assert.deepEqual((await save(a.admin, 1, null)).policy, {
    revision: 2,
    missedOfferLimit: null,
    notReadyReasonRequired: true,
  });
  // #1329 the reason switch has its own line in the history
  const optional = await saveAgentPolicy(
    application,
    a.admin,
    { expectedRevision: 2, missedOfferLimit: null, notReadyReasonRequired: false },
    'c-2',
  );
  assert.deepEqual(optional.policy, {
    revision: 3,
    missedOfferLimit: null,
    notReadyReasonRequired: false,
  });
  // a Console that predates the switch changes the limit and leaves the switch as it is
  assert.deepEqual((await save(a.admin, 3, 1)).policy, {
    revision: 4,
    missedOfferLimit: 1,
    notReadyReasonRequired: false,
  });
  assert.deepEqual((await save(a.admin, 4, null)).policy.notReadyReasonRequired, false);

  const read = await readAgentPolicy(application, a.supervisor);
  assert.equal(read.canEdit, false);
  await assert.rejects(save(a.supervisor, 5, 4), refused('FORBIDDEN'));
  await assert.rejects(readAgentPolicy(application, a.agent), refused('FORBIDDEN'));
  await assert.rejects(readAgentPolicy(application, a.formerAdmin), refused('FORBIDDEN'));

  // another tenant sees none of it, and cannot be reached with its own Admin
  assert.equal((await readAgentPolicy(application, b.admin)).policy.revision, 0);
  await assert.rejects(
    readAgentPolicy(application, { tenantId: b.tenantId, userId: a.admin.userId }),
    refused('FORBIDDEN'),
  );

  const history = await readConfigHistory(application, { ...a.admin, roles: ['admin'] }, {});
  assert.deepEqual(
    history.items.map((item) => [item.object.type, item.changes]),
    [
      ['agentPolicy', [{ field: 'missedOfferLimit', before: 1, after: null }]],
      ['agentPolicy', [{ field: 'missedOfferLimit', before: null, after: 1 }]],
      ['agentPolicy', [{ field: 'notReadyReasonRequired', before: true, after: false }]],
      ['agentPolicy', [{ field: 'missedOfferLimit', before: 2, after: null }]],
      ['agentPolicy', [{ field: 'missedOfferLimit', before: null, after: 2 }]],
    ],
  );
  await withTenantDatabaseTransaction(application, a.tenantId, async (tx) => {
    assert.equal(await tx.tenantAgentPolicyAuditEvent.count(), 5);
  });
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.tenantAgentPolicyAuditEvent.deleteMany({}),
    ),
  );
});
