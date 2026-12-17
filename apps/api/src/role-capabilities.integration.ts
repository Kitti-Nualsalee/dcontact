import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { HttpException, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaClient } from '@d-contact/db';
import { DispositionsController, DISPOSITIONS_DATABASE } from './dispositions-api.js';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { ROLE_CAPABILITIES_DATABASE, RoleCapabilitiesController } from './role-capabilities-api.js';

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

@Module({
  controllers: [RoleCapabilitiesController, DispositionsController],
  providers: [
    { provide: ROLE_CAPABILITIES_DATABASE, useValue: application },
    { provide: DISPOSITIONS_DATABASE, useValue: application },
  ],
})
class RolesModule {}

async function tenant() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Roles',
      slug: `roles-${tenantId.slice(0, 8)}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Service' } });
  return async (role: 'ADMIN' | 'SUPERVISOR' | 'AGENT', isActive = true) => {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role,
        isActive,
        displayName: role,
        email: `${id}@example.test`,
        passwordHash: 'x',
      },
    });
    return (roles: string[]) =>
      ({
        gatewayIdentity: { tenantId, userId: id, roles },
      }) as unknown as AuthenticatedGatewayRequest;
  };
}

test('the mounted controllers make the table; members are active accounts of the same tenant', async () => {
  const app = await NestFactory.createApplicationContext(RolesModule, { logger: false });
  try {
    const controller = app.get(RoleCapabilitiesController);
    const user = await tenant();
    const admin = await user('ADMIN');
    const agent = await user('AGENT');
    await user('AGENT');
    await user('AGENT', false);
    await (
      await tenant()
    )('AGENT');

    const view = await controller.read(admin(['admin']));
    assert.deepEqual(
      view.roles.map(({ id, members }) => [id, members]),
      [
        ['agent', 2],
        ['supervisor', 0],
        ['admin', 1],
        ['employee', 0],
        ['wfm_planner', null],
        ['compliance', null],
        ['phone.use', null],
      ],
    );
    assert.deepEqual(
      view.capabilities.map(({ id }) => id),
      ['dispositions', 'settingsHistory'],
    );

    const forbidden = (error: unknown) =>
      error instanceof HttpException && error.getStatus() === 403;
    // the role in the token is not enough: the database decides
    await assert.rejects(controller.read(agent(['admin'])), forbidden);
    await assert.rejects(controller.read((await user('SUPERVISOR'))(['admin'])), forbidden);
    await assert.rejects(controller.read((await user('ADMIN', false))(['admin'])), forbidden);
    await controller.read(agent(['compliance']));
  } finally {
    await app.close();
  }
});
