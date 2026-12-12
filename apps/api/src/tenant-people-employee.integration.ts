/**
 * #1164 (ADR-040): People invites a Phone-only employee (EMPLOYEE) only in a tenant with `module_phone`; the employee
 * needs an extension from the pool like an Agent but does not count toward the Agent limit
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { Module, type INestApplication } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { TenantPeopleController, TENANT_PEOPLE_READINESS } from './tenant-people-api.js';
import { TENANT_VOICE_DATABASE, TenantVoiceCatalogController } from './tenant-voice-catalog-api.js';
import {
  OidcGlobalGuard,
  OIDC_ACCESS_TOKEN_VERIFIER,
  TENANT_LIFECYCLE,
  GATEWAY_DIAGNOSTICS,
} from './gateway-auth.js';

test('#1164 People invites an employee only with Phone, by extension, outside the Agent limit', async () => {
  const owner = new PrismaClient();
  const application = new PrismaClient({
    datasources: {
      db: {
        url:
          process.env.APPLICATION_DATABASE_URL ??
          'postgresql://dcontact_app:dcontact_app@127.0.0.1:15438/dcontact?schema=public',
      },
    },
  });
  const tenantId = randomUUID(),
    teamId = randomUUID(),
    adminId = randomUUID(),
    agentId = randomUUID();
  const slug = `emp-${tenantId}`;
  const issuer = 'https://emp-idp.test/realms/dcontact';
  const node = {
    telephonyNodeId: 'sandbox-node',
    releaseDigest: 'b'.repeat(64),
    dialplanDigest: 'c'.repeat(64),
    extensions: ['1104', '1105'],
  };
  const pool = node.extensions.map((ref) => ({
    ref,
    telephonyNodeId: node.telephonyNodeId,
    releaseDigest: node.releaseDigest,
    dialplanDigest: node.dialplanDigest,
  }));
  let app: INestApplication | undefined;
  let employeeReady = false;
  try {
    await owner.tenant.create({
      data: { id: tenantId, name: 'Employee test', slug, sipDomain: `${slug}.test` },
    });
    await owner.team.create({ data: { id: teamId, tenantId, name: 'Employee team' } });
    await owner.user.createMany({
      data: [
        { id: adminId, role: 'ADMIN' as const, extension: null },
        // the one Agent the policy allows is already taken
        { id: agentId, role: 'AGENT' as const, extension: '1199' },
      ].map(({ id, role, extension }) => ({
        id,
        tenantId,
        teamId,
        keycloakId: id,
        email: `${id}@emp.test`,
        displayName: role,
        role,
        extension,
        passwordHash: '!keycloak-managed',
      })),
    });
    await owner.$executeRaw`INSERT INTO tenant_voice_identity_bindings(tenant_id,user_id,issuer,subject_id,client_id,tenant_slug,organization_id,identity_class,source_kind,evidence_ref,evidence_digest,verified_by_operator_subject,verified_at,revision,is_active) VALUES(${tenantId}::uuid,${adminId}::uuid,${issuer},${adminId},'dcontact-console',${slug},${tenantId}::uuid,'TENANT_USER','BOOTSTRAP_MANIFEST','isolated-bootstrap-manifest',${'a'.repeat(64)},'sandbox-operator',now(),1,true)`;
    // a tenant with a plan: the policy comes from the plan snapshot; Phone starts off
    await owner.tenantPlanBinding.create({
      data: {
        tenantId,
        planCode: 'starter',
        planVersion: 1,
        snapshotDigest: 'a'.repeat(64),
        entitlements: { module_phone: false },
        provisioningRequestId: randomUUID(),
      },
    });
    await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,source_plan_digest,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason,extension_pool) VALUES(${tenantId}::uuid,1,'PLAN_SNAPSHOT',${'a'.repeat(64)},5,1,1,1,'sandbox-operator',now(),'isolated-test','Reservation test only',${JSON.stringify(pool)}::jsonb)`;
    const verifyAccessToken = async () => ({
      iss: issuer,
      sub: adminId,
      azp: 'dcontact-console',
      tenant_id: tenantId,
      tenant_slug: slug,
      organization: { [slug]: { tenant_id: [tenantId] } },
      dc_user_id: adminId,
      sid: 'employee-test-session',
      exp: 2_000_000_000,
      realm_access: { roles: ['admin'] },
      dc_identity_class: 'TENANT_USER',
    });
    @Module({
      controllers: [TenantPeopleController, TenantVoiceCatalogController],
      providers: [
        { provide: TENANT_VOICE_DATABASE, useValue: application },
        {
          provide: TENANT_PEOPLE_READINESS,
          useValue: {
            isReady: async () => true,
            nodesForTenant: () => [node],
            canReconcileInvitation: async () => false,
            canResendInvitation: async () => false,
            canInviteEmployee: async () => employeeReady,
          },
        },
        { provide: OIDC_ACCESS_TOKEN_VERIFIER, useValue: { verifyAccessToken } },
        { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
        { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
        { provide: APP_GUARD, useClass: OidcGlobalGuard },
      ],
    })
    class TestModule {}
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1/tenant-voice`;
    const invite = (fields: Record<string, unknown>) =>
      fetch(`${base}/people/users`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
        body: JSON.stringify({
          commandId: randomUUID(),
          teamId,
          displayName: 'Employee',
          email: `${randomUUID()}@emp.test`,
          role: 'EMPLOYEE',
          extensionRef: '1104',
          ...fields,
        }),
      });

    const capability = async () =>
      (
        (await (
          await fetch(`${base}/capabilities`, { headers: { authorization: 'Bearer admin' } })
        ).json()) as { employee: { ready: boolean; reasons: string[] } }
      ).employee;
    assert.deepEqual(await capability(), { ready: false, reasons: ['PHONE_NOT_ENABLED'] });
    const keycloakNotReady = await invite({});
    assert.equal(keycloakNotReady.status, 503);
    assert.equal(((await keycloakNotReady.json()) as { code?: string }).code, 'EMPLOYEE_NOT_READY');
    employeeReady = true;
    const noPhone = await invite({});
    assert.equal(noPhone.status, 409);
    assert.equal(((await noPhone.json()) as { code?: string }).code, 'PHONE_NOT_ENABLED');

    await owner.tenantPlanBinding.update({
      where: { tenantId },
      data: { entitlements: { module_phone: true } },
    });
    assert.deepEqual(await capability(), { ready: true, reasons: [] });
    employeeReady = false;
    assert.deepEqual(await capability(), { ready: false, reasons: ['CAPABILITY_NOT_READY'] });
    employeeReady = true;
    assert.equal((await invite({ extensionRef: null })).status, 400);
    const outsidePool = await invite({ extensionRef: '1300' });
    assert.equal(outsidePool.status, 409);
    assert.equal(((await outsidePool.json()) as { code?: string }).code, 'EXTENSION_NOT_RESERVED');
    const accepted = await invite({});
    assert.equal(accepted.status, 202, await accepted.clone().text());
    const { userId } = (await accepted.json()) as { userId: string };
    const agentLimit = await invite({ role: 'AGENT', extensionRef: '1105' });
    assert.equal(agentLimit.status, 429, 'the employee did not use the one Agent seat');
    const created = await withTenantDatabaseTransaction(application, tenantId, (transaction) =>
      transaction.user.findUniqueOrThrow({
        where: { id: userId },
        select: { role: true, extension: true, isActive: true },
      }),
    );
    assert.deepEqual(created, { role: 'EMPLOYEE', extension: '1104', isActive: false });
    const lifecycle = await withTenantDatabaseTransaction(
      application,
      tenantId,
      (transaction) => transaction.$queryRaw<{ creationRole: string }[]>`
        SELECT creation_role AS "creationRole" FROM tenant_user_lifecycles WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`,
    );
    assert.deepEqual(lifecycle, [{ creationRole: 'EMPLOYEE' }]);
  } finally {
    await app?.close();
    await owner.$disconnect();
    await application.$disconnect();
  }
});
