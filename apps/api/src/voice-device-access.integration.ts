/**
 * The D-Phones of a user outside the Agent's Softphone panel, over HTTP on real Postgres with the app role:
 * a Phone user who is not an Agent (`/api/v1/phone/devices`) and an Admin for any user of the tenant
 * (`/api/v1/tenant-voice/people/users/:id/devices`, ADR-039 item 4)
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient } from '@d-contact/db';
import type { VerifiedOidcClaims } from '@d-contact/workspace-session';
import type { AgentSipCredentialService } from './agent-sip-credentials.js';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import {
  PeopleDevicesController,
  PhoneDevicesController,
  VoiceDeviceController,
  VOICE_DEVICE_STORE,
} from './voice-device-api.js';
import {
  InMemoryDeviceHubBus,
  VOICE_DEVICE_HUB,
  VoiceDeviceHub,
  type DeviceBusMessage,
} from './voice-device-hub.js';
import { VoiceDeviceStore } from './voice-device-store.js';

const owner = new PrismaClient();
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});
const ISSUER = 'https://identity.example.test/realms/dcontact';

/** the token is `tenantId|userId|role,role` */
function claims(token: string): VerifiedOidcClaims {
  const [tenantId, userId, roles] = token.split('|') as [string, string, string];
  const tenantSlug = `access-${tenantId}`;
  // `iss` and `azp` are read from the verified token by the Admin routes
  const verified: VerifiedOidcClaims & Record<string, unknown> = {
    iss: ISSUER,
    sub: userId,
    azp: 'dcontact-console',
    tenant_id: tenantId,
    tenant_slug: tenantSlug,
    organization: { [tenantSlug]: { tenant_id: [tenantId] } },
    dc_user_id: userId,
    sid: `session-${userId}`,
    exp: 2_000_000_000,
    realm_access: { roles: roles.split(',') },
  };
  return verified;
}

async function tenant(phone = true) {
  const id = randomUUID();
  const slug = `access-${id}`;
  await owner.tenant.create({ data: { id, name: 'Access', slug, sipDomain: `${id}.t` } });
  await owner.tenantPlanBinding.create({
    data: {
      tenantId: id,
      planCode: 'growth',
      planVersion: 1,
      snapshotDigest: '0'.repeat(64),
      entitlements: { module_phone: phone },
      provisioningRequestId: randomUUID(),
    },
  });
  const user = async (role: 'AGENT' | 'ADMIN' | 'EMPLOYEE' | 'SUPERVISOR') => {
    const userId = randomUUID();
    await owner.user.create({
      data: {
        id: userId,
        tenantId: id,
        email: `${userId}@access.test`,
        passwordHash: 'test',
        displayName: role,
        role,
        keycloakId: userId,
      },
    });
    return userId;
  };
  /** the proof the people routes ask of an Admin */
  const bind = (userId: string) =>
    owner.$executeRaw`INSERT INTO tenant_voice_identity_bindings(tenant_id,user_id,issuer,subject_id,client_id,tenant_slug,organization_id,identity_class,source_kind,evidence_ref,evidence_digest,verified_by_operator_subject,verified_at,revision,is_active)
      VALUES(${id}::uuid,${userId}::uuid,${ISSUER},${userId},'dcontact-console',${slug},${id}::uuid,'TENANT_USER','BOOTSTRAP_MANIFEST','access-fixture',${'a'.repeat(64)},'fixture-operator',now(),1,true)`;
  return { id, user, bind };
}

async function setup(t: TestContext, enabled = true) {
  const store = new VoiceDeviceStore(application, {
    sipCredentials: {} as AgentSipCredentialService,
  });
  const bus = new InMemoryDeviceHubBus();
  const sent: DeviceBusMessage[] = [];
  bus.subscribe((message) => void sent.push(message));
  const hub = new VoiceDeviceHub(
    store,
    { verifyHandshake: () => Promise.reject(new Error('unused')) },
    bus,
    { simulatorEnabled: false },
  );
  @Module({
    controllers: [VoiceDeviceController, PhoneDevicesController, PeopleDevicesController],
    providers: [
      ...(enabled
        ? [
            { provide: VOICE_DEVICE_STORE, useValue: store },
            { provide: VOICE_DEVICE_HUB, useValue: hub },
          ]
        : []),
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: { verifyAccessToken: async (token: string) => claims(token) },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write: () => undefined } },
      { provide: APP_GUARD, useClass: OidcGlobalGuard },
    ],
  })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const tenants = new Set<string>();
  t.after(async () => {
    await app.close();
    // the sweep of every tenant must not find these devices in a later test
    await owner.agentVoiceDevice.updateMany({
      where: { tenantId: { in: [...tenants] } },
      data: { connectionId: null, connectedAt: null },
    });
  });
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const call = async (method: string, path: string, token: string) => {
    const response = await fetch(`${base}/api/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const device = async (tenantId: string, userId: string, phoneLine = false) => {
    tenants.add(tenantId);
    const { deviceId } = await store.register(
      { tenantId, userId },
      {
        kind: 'desktop',
        label: 'Desk',
        appVersion: '1.0.0',
        capabilities: ['sip'],
        connectionId: randomUUID(),
        correlationId: 'c',
        phoneLine,
      },
    );
    return deviceId;
  };
  const revocation = (deviceId: string) =>
    owner.agentVoiceDeviceEvent.findMany({
      where: { deviceId, action: 'REVOKED' },
      select: { userId: true, actorUserId: true },
    });
  return { call, device, revocation, sent, store };
}

test.after(async () => {
  await owner.$disconnect();
  await application.$disconnect();
});

test('a Phone user who is not an Agent sees and revokes only their own devices', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const me = await a.user('EMPLOYEE');
  const mate = await a.user('EMPLOYEE');
  const mine = await f.device(a.id, me, true);
  const theirs = await f.device(a.id, mate, true);
  const token = `${a.id}|${me}|phone.use`;

  // the Agent routes stay closed to them
  assert.equal((await f.call('GET', 'workspace/agent/voice-devices', token)).status, 403);

  const listed = await f.call('GET', 'phone/devices', token);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.deviceLimit, 10);
  assert.deepEqual(
    listed.body.devices.map((d: { deviceId: string }) => d.deviceId),
    [mine],
  );
  assert.deepEqual(Object.keys(listed.body.devices[0]).sort(), [
    'appVersion',
    'deviceId',
    'kind',
    'label',
    'lastSeenAt',
    'online',
  ]);

  const other = await f.call('POST', `phone/devices/${theirs}/revoke`, token);
  assert.deepEqual([other.status, other.body.code], [404, 'DEVICE_UNKNOWN']);
  assert.equal((await f.call('POST', 'phone/devices/not-a-uuid/revoke', token)).status, 400);

  assert.deepEqual(await f.call('POST', `phone/devices/${mine}/revoke`, token), {
    status: 200,
    body: { revoked: true },
  });
  // the device is told to stop, and the audit has no other actor
  assert.ok(f.sent.some((m) => m.kind === 'close' && m.deviceId === mine));
  assert.deepEqual(await f.revocation(mine), [{ userId: me, actorUserId: null }]);
  assert.deepEqual((await f.call('GET', 'phone/devices', token)).body.devices, []);
  assert.equal((await f.revocation(theirs)).length, 0);
});

test('revoking makes room for a Phone user whose account is full', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const me = await a.user('EMPLOYEE');
  const devices: string[] = [];
  for (let i = 0; i < 10; i++) devices.push(await f.device(a.id, me, true));
  await assert.rejects(f.device(a.id, me, true), { code: 'DEVICE_LIMIT' });
  const token = `${a.id}|${me}|phone.use`;
  assert.equal((await f.call('POST', `phone/devices/${devices[0]}/revoke`, token)).status, 200);
  await f.device(a.id, me, true);
});

test('without the Phone role or the Phone module there is no device list', async (t) => {
  const f = await setup(t);
  const a = await tenant(false);
  const me = await a.user('EMPLOYEE');
  assert.equal((await f.call('GET', 'phone/devices', `${a.id}|${me}|phone.use`)).status, 403);
  const b = await tenant();
  const agent = await b.user('AGENT');
  assert.equal((await f.call('GET', 'phone/devices', `${b.id}|${agent}|agent`)).status, 403);
});

test('an Admin sees and revokes the devices of any user, and the audit names the Admin', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const admin = await a.user('ADMIN');
  await a.bind(admin);
  const agent = await a.user('AGENT');
  const employee = await a.user('EMPLOYEE');
  const token = `${a.id}|${admin}|admin`;
  const users = 'tenant-voice/people/users';
  const agentDevice = await f.device(a.id, agent);
  const employeeDevice = await f.device(a.id, employee, true);
  // an account already disabled can still hold a device to take away
  await owner.user.update({ where: { id: employee }, data: { isActive: false } });

  const listed = await f.call('GET', `${users}/${employee}/devices`, token);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.devices[0].deviceId, employeeDevice);

  // the device must belong to the user in the path
  const mismatch = await f.call(
    'POST',
    `${users}/${employee}/devices/${agentDevice}/revoke`,
    token,
  );
  assert.deepEqual([mismatch.status, mismatch.body.code], [404, 'DEVICE_UNKNOWN']);

  for (const [userId, deviceId] of [
    [employee, employeeDevice],
    [agent, agentDevice],
  ] as const) {
    const revoked = await f.call('POST', `${users}/${userId}/devices/${deviceId}/revoke`, token);
    assert.deepEqual(revoked, { status: 200, body: { revoked: true } });
    assert.deepEqual(await f.revocation(deviceId), [{ userId, actorUserId: admin }]);
    assert.ok(f.sent.some((m) => m.kind === 'close' && m.deviceId === deviceId));
  }
  // a repeated revoke changes nothing and writes no second audit
  const again = await f.call('POST', `${users}/${agent}/devices/${agentDevice}/revoke`, token);
  assert.equal(again.status, 200);
  assert.equal((await f.revocation(agentDevice)).length, 1);
  const unknown = await f.call('GET', `${users}/${randomUUID()}/devices`, token);
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'USER_NOT_FOUND']);
});

test('an Admin does not take the device away while the Agent has customer work on it', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const admin = await a.user('ADMIN');
  await a.bind(admin);
  const agent = await a.user('AGENT');
  const deviceId = await f.device(a.id, agent);
  const now = new Date();
  await owner.agentWorkSessionLease.create({
    data: {
      id: randomUUID(),
      tenantId: a.id,
      userId: agent,
      surface: 'workspace',
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      voiceDeviceId: deviceId,
    },
  });
  await owner.interaction.create({
    data: {
      tenantId: a.id,
      agentId: agent,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
    },
  });
  const refused = await f.call(
    'POST',
    `tenant-voice/people/users/${agent}/devices/${deviceId}/revoke`,
    `${a.id}|${admin}|admin`,
  );
  assert.deepEqual([refused.status, refused.body.code], [409, 'VOICE_DEVICE_BUSY']);
  assert.equal((await f.revocation(deviceId)).length, 0);
});

test('an Agent on the Phone page follows the same rules as in the Softphone panel', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const agent = await a.user('AGENT');
  const deviceId = await f.device(a.id, agent, true);
  const now = new Date();
  const leaseId = randomUUID();
  await owner.agentWorkSessionLease.create({
    data: {
      id: leaseId,
      tenantId: a.id,
      userId: agent,
      surface: 'workspace',
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      voiceDeviceId: deviceId,
    },
  });
  await owner.agentStateLog.create({
    data: { tenantId: a.id, userId: agent, state: 'AVAILABLE', startedAt: now },
  });
  const work = await owner.interaction.create({
    data: {
      tenantId: a.id,
      agentId: agent,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
    },
  });
  const token = `${a.id}|${agent}|agent,phone.use`;
  const path = `phone/devices/${deviceId}/revoke`;
  const refused = await f.call('POST', path, token);
  assert.deepEqual([refused.status, refused.body.code], [409, 'VOICE_DEVICE_BUSY']);

  await owner.interaction.update({
    where: { id: work.id },
    data: { state: 'COMPLETED', endedAt: new Date() },
  });
  assert.equal((await f.call('POST', path, token)).status, 200);
  const lease = await owner.agentWorkSessionLease.findFirstOrThrow({ where: { id: leaseId } });
  assert.equal(lease.voiceDeviceId, null);
  const state = await owner.agentStateLog.findFirst({
    where: { tenantId: a.id, userId: agent },
    orderBy: { startedAt: 'desc' },
  });
  // no customer work is offered to an Agent whose device is gone
  assert.notEqual(state?.state, 'AVAILABLE');
});

test('a live Phone call does not keep a device from being revoked', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const me = await a.user('EMPLOYEE');
  const deviceId = await f.device(a.id, me, true);
  await owner.phoneCall.create({
    data: {
      tenantId: a.id,
      id: randomUUID(),
      userId: me,
      direction: 'INBOUND',
      routeCode: '3001',
      destination: '+66810000001',
      extension: '1001',
      status: 'ANSWERED',
      deviceLegUuid: randomUUID(),
      remoteLegUuid: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
      dispatchedAt: new Date(),
      deviceAnsweredAt: new Date(),
      answeredAt: new Date(),
    },
  });
  const revoked = await f.call(
    'POST',
    `phone/devices/${deviceId}/revoke`,
    `${a.id}|${me}|phone.use`,
  );
  assert.equal(revoked.status, 200);
});

test('an Admin who revokes their own device from People is the named actor', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const admin = await a.user('ADMIN');
  await a.bind(admin);
  const deviceId = await f.device(a.id, admin, true);
  const revoked = await f.call(
    'POST',
    `tenant-voice/people/users/${admin}/devices/${deviceId}/revoke`,
    `${a.id}|${admin}|admin`,
  );
  assert.equal(revoked.status, 200);
  assert.deepEqual(await f.revocation(deviceId), [{ userId: admin, actorUserId: admin }]);
});

test('only a proven Admin of the same tenant reaches the devices of other users', async (t) => {
  const f = await setup(t);
  const a = await tenant();
  const b = await tenant();
  const employee = await a.user('EMPLOYEE');
  const deviceId = await f.device(a.id, employee, true);
  const path = `tenant-voice/people/users/${employee}/devices`;

  const foreign = await b.user('ADMIN');
  await b.bind(foreign);
  const supervisor = await a.user('SUPERVISOR');
  await a.bind(supervisor);
  const unbound = await a.user('ADMIN');
  for (const [token, status] of [
    // another tenant's Admin learns nothing about the user
    [`${b.id}|${foreign}|admin`, 404],
    [`${a.id}|${supervisor}|supervisor`, 403],
    // the role in the token alone is not enough
    [`${a.id}|${supervisor}|admin`, 403],
    [`${a.id}|${unbound}|admin`, 403],
    [`${a.id}|${employee}|phone.use`, 403],
  ] as const) {
    assert.equal((await f.call('GET', path, token)).status, status, token);
    assert.equal((await f.call('POST', `${path}/${deviceId}/revoke`, token)).status, status, token);
  }
  assert.equal((await f.revocation(deviceId)).length, 0);
});

test('the Device Hub is off: no Phone list, and the Admin route says not ready', async (t) => {
  const f = await setup(t, false);
  const a = await tenant();
  const me = await a.user('EMPLOYEE');
  assert.equal((await f.call('GET', 'phone/devices', `${a.id}|${me}|phone.use`)).status, 404);
  const admin = await f.call(
    'GET',
    `tenant-voice/people/users/${me}/devices`,
    `${a.id}|${me}|admin`,
  );
  assert.deepEqual([admin.status, admin.body.code], [503, 'CAPABILITY_NOT_READY']);
});
