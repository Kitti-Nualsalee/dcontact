/**
 * #1164 (ADR-040): `GET /api/v1/me/capabilities` through the application role (RLS on): customer work comes from an
 * active AGENT row with role `agent`, Phone from `phone.use` and the tenant's `module_phone`
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { canUseInternalChat } from './internal-chat-access.js';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { MeCapabilitiesController } from './me-capabilities-api.js';

const applicationUrl =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';

type Role = 'AGENT' | 'SUPERVISOR' | 'ADMIN' | 'EMPLOYEE';

async function fixture(t: TestContext) {
  const owner = new PrismaClient();
  const application = new PrismaClient({ datasources: { db: { url: applicationUrl } } });
  const withPhone = randomUUID();
  const withoutPhone = randomUUID();
  t.after(async () => {
    for (const id of [withPhone, withoutPhone]) {
      await owner.user.deleteMany({ where: { tenantId: id } });
      await owner.tenantPlanBinding.deleteMany({ where: { tenantId: id } });
      await owner.tenant.deleteMany({ where: { id } });
    }
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  for (const [id, phone] of [
    [withPhone, true],
    [withoutPhone, false],
  ] as const) {
    await owner.tenant.create({
      data: { id, name: id, slug: `caps-${id}`, sipDomain: `${id.slice(0, 8)}.caps.test` },
    });
    await owner.tenantPlanBinding.create({
      data: {
        tenantId: id,
        planCode: 'starter',
        planVersion: 1,
        snapshotDigest: 'a'.repeat(64),
        entitlements: { module_phone: phone },
        provisioningRequestId: randomUUID(),
      },
    });
  }
  let extension = 2000;
  async function user(tenantId: string, role: Role, isActive = true) {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        email: `${id}@test.invalid`,
        displayName: 'Person',
        passwordHash: 'unused',
        role,
        extension: String(extension++),
        isActive,
      },
    });
    return id;
  }
  const controller = new MeCapabilitiesController(application);
  const read = (tenantId: string, userId: string, roles: string[]) =>
    controller.read({
      gatewayIdentity: { tenantId, userId, roles },
    } as unknown as AuthenticatedGatewayRequest);
  return { withPhone, withoutPhone, user, read };
}

test('#1164 an employee has Phone and no customer work', async (t) => {
  const { withPhone, user, read } = await fixture(t);
  const employee = await user(withPhone, 'EMPLOYEE');
  assert.deepEqual(await read(withPhone, employee, ['employee', 'phone.use']), {
    customerWork: false,
    phone: true,
  });
});

test('#1164 an Agent with phone.use has both; without it, customer work only', async (t) => {
  const { withPhone, user, read } = await fixture(t);
  const agent = await user(withPhone, 'AGENT');
  assert.deepEqual(await read(withPhone, agent, ['agent', 'phone.use']), {
    customerWork: true,
    phone: true,
  });
  assert.deepEqual(await read(withPhone, agent, ['agent']), { customerWork: true, phone: false });
});

test('#1164 a supervisor holds agent by composite but has no work session', async (t) => {
  const { withPhone, user, read } = await fixture(t);
  const supervisor = await user(withPhone, 'SUPERVISOR');
  assert.deepEqual(await read(withPhone, supervisor, ['supervisor', 'agent', 'phone.use']), {
    customerWork: false,
    phone: true,
  });
});

test('#1164 no Phone without module_phone, for an inactive user, or across tenants', async (t) => {
  const { withPhone, withoutPhone, user, read } = await fixture(t);
  const employee = await user(withoutPhone, 'EMPLOYEE');
  assert.deepEqual(await read(withoutPhone, employee, ['employee', 'phone.use']), {
    customerWork: false,
    phone: false,
  });
  const disabled = await user(withPhone, 'AGENT', false);
  assert.deepEqual(await read(withPhone, disabled, ['agent', 'phone.use']), {
    customerWork: false,
    phone: false,
  });
  // a token of one tenant does not read a user row of another
  const elsewhere = await user(withPhone, 'EMPLOYEE');
  assert.deepEqual(await read(withoutPhone, elsewhere, ['employee', 'phone.use']), {
    customerWork: false,
    phone: false,
  });
});

test('#1164 an employee does not use team chat', async (t) => {
  const { withPhone, user } = await fixture(t);
  const owner = new PrismaClient();
  t.after(() => owner.$disconnect());
  await owner.tenantPlanBinding.update({
    where: { tenantId: withPhone },
    data: { entitlements: { module_phone: true, module_collab: true } },
  });
  const employee = await user(withPhone, 'EMPLOYEE');
  const agent = await user(withPhone, 'AGENT');
  const can = (userId: string) =>
    withTenantDatabaseTransaction(owner, withPhone, (tx) =>
      canUseInternalChat(tx, withPhone, userId),
    );
  assert.equal(await can(employee), false);
  assert.equal(await can(agent), true);
});
