import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { HttpException } from '@nestjs/common';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { InternalChatController } from './internal-chat-api.js';

const appUrl = process.env.APPLICATION_DATABASE_URL;
const seedUrl = process.env.DATABASE_URL;

test(
  'internal chat persists one copy, isolates tenants and participants, and checks active users',
  {
    skip:
      !appUrl || !seedUrl ? 'Requires separate PostgreSQL app-role and seed connections' : false,
  },
  async () => {
    const owner = new PrismaClient({ datasourceUrl: seedUrl });
    const app = new PrismaClient({ datasourceUrl: appUrl });
    const tenantId = randomUUID();
    const otherTenant = randomUUID();
    const disabledTenant = randomUUID();
    const [alice, bob, coworker, stranger, disabled] = Array.from({ length: 5 }, () =>
      randomUUID(),
    ) as [string, string, string, string, string];
    const users = [alice, bob, coworker, stranger, disabled];
    const request = (userId: string, tenant = tenantId) =>
      ({
        gatewayIdentity: { tenantId: tenant, userId, roles: ['agent'] },
      }) as unknown as AuthenticatedGatewayRequest;
    const status = (expected: number) => (error: unknown) =>
      error instanceof HttpException && error.getStatus() === expected;

    try {
      const [role] = await app.$queryRaw<{ bypass: boolean }[]>`
      SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`;
      assert.equal(role?.bypass, false);
      for (const id of [tenantId, otherTenant, disabledTenant]) {
        await owner.tenant.create({ data: { id, name: id, slug: id, sipDomain: `${id}.test` } });
        await owner.tenantPlanBinding.create({
          data: {
            tenantId: id,
            planCode: 'starter',
            planVersion: 1,
            snapshotDigest: 'a'.repeat(64),
            entitlements: { module_collab: id !== disabledTenant },
            provisioningRequestId: randomUUID(),
          },
        });
      }
      await owner.user.createMany({
        data: users.map((id, index) => ({
          id,
          tenantId: index < 3 ? tenantId : index === 3 ? otherTenant : disabledTenant,
          email: `${id}@example.test`,
          displayName: ['Alice Chat', 'Bob Chat', 'Coworker', 'Stranger', 'Disabled'][index]!,
          passwordHash: 'fixture',
        })),
      });
      const controller = new InternalChatController(app);
      const people = await controller.search(request(alice), { query: 'chat' });
      assert.deepEqual(
        people.map((p) => p.id),
        [bob],
      );
      await assert.rejects(
        async () => controller.search(request(disabled, disabledTenant), { query: '' }),
        status(403),
      );
      await assert.rejects(async () => controller.history(request(alice), stranger), status(404));
      await assert.rejects(
        async () =>
          controller.send(request(alice), stranger, { id: randomUUID(), body: 'Private message' }),
        status(404),
      );

      const message = { id: randomUUID(), body: 'Private message' };
      const [first, retried] = await Promise.all([
        controller.send(request(alice), bob, message),
        controller.send(request(alice), bob, message),
      ]);
      assert.deepEqual(first, retried);
      await assert.rejects(
        async () => controller.send(request(alice), coworker, message),
        status(409),
      );
      assert.deepEqual((await controller.history(request(bob), alice)).messages, [first]);
      assert.deepEqual((await controller.history(request(coworker), alice)).messages, []);
      const visible = (actor: string, tenant = tenantId) =>
        withTenantDatabaseTransaction(app, tenant, async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.chat_user_id', ${actor}, true)`;
          return tx.internalDirectMessage.count();
        });
      assert.equal(await visible(coworker), 0);
      assert.equal(await visible(alice, otherTenant), 0);
      assert.equal(await visible(alice), 1);
      assert.equal(await app.internalDirectMessage.count(), 0);

      await owner.user.update({ where: { id: bob }, data: { isActive: false } });
      await assert.rejects(async () => controller.history(request(bob), alice), status(403));
      await assert.rejects(async () => controller.history(request(alice), bob), status(404));
    } finally {
      await owner.internalDirectMessage.deleteMany({ where: { tenantId } });
      await owner.user.deleteMany({ where: { id: { in: users } } });
      await owner.tenantPlanBinding.deleteMany({
        where: { tenantId: { in: [tenantId, otherTenant, disabledTenant] } },
      });
      await owner.tenant.deleteMany({
        where: { id: { in: [tenantId, otherTenant, disabledTenant] } },
      });
      await Promise.all([owner.$disconnect(), app.$disconnect()]);
    }
  },
);
