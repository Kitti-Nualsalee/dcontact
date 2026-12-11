/**
 * #1100 (ADR-039) over HTTP on real Postgres with the app role: the voice-device routes, the AVAILABLE check with an
 * attached device, the browser credential refusal, and isolation between Agents
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { ConflictException, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient } from '@d-contact/db';
import type { VerifiedOidcClaims } from '@d-contact/workspace-session';
import { AGENT_SIP_CREDENTIALS, type AgentSipCredentialService } from './agent-sip-credentials.js';
import { AgentWorkspaceController, AGENT_WORKSPACE_DATABASE } from './agent-workspace-api.js';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import { VoiceDeviceController, VOICE_DEVICE_STORE } from './voice-device-api.js';
import { InMemoryDeviceHubBus, VOICE_DEVICE_HUB, VoiceDeviceHub } from './voice-device-hub.js';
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

function claims(token: string): VerifiedOidcClaims {
  const [tenantId, userId] = token.split('|');
  const tenantSlug = `tenant-${tenantId}`;
  return {
    tenant_id: tenantId,
    tenant_slug: tenantSlug,
    organization: { [tenantSlug]: { tenant_id: [tenantId] } },
    dc_user_id: userId,
    sid: `session-${userId}`,
    exp: 2_000_000_000,
    realm_access: { roles: ['agent'] },
  };
}

async function setup(t: TestContext, enabled = true) {
  const tenantId = randomUUID();
  const agent = randomUUID();
  const mate = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Devices',
      slug: `devices-${tenantId}`,
      sipDomain: `${tenantId}.t`,
    },
  });
  await owner.user.createMany({
    data: [agent, mate].map((id) => ({
      id,
      tenantId,
      email: `agent-${id}@devices.test`,
      passwordHash: 'test',
      displayName: 'Agent',
      role: 'AGENT' as const,
    })),
  });
  // the real service checks the attached device under the lease lock; this stand-in does the same check
  const credentials = {
    issue: async (input: { workSessionLeaseId: string; voiceDeviceId?: string | null }) => {
      const lease = await owner.agentWorkSessionLease.findUniqueOrThrow({
        where: { id: input.workSessionLeaseId },
        select: { voiceDeviceId: true },
      });
      if (input.voiceDeviceId !== undefined && lease.voiceDeviceId !== input.voiceDeviceId)
        throw new ConflictException({
          code: input.voiceDeviceId === null ? 'VOICE_DEVICE_ATTACHED' : 'DEVICE_NOT_ATTACHED',
        });
      return { leaseId: input.workSessionLeaseId };
    },
  } as unknown as AgentSipCredentialService;
  const store = new VoiceDeviceStore(application, { sipCredentials: credentials });
  const hub = new VoiceDeviceHub(
    store,
    { verifyHandshake: () => Promise.reject(new Error('unused')) },
    new InMemoryDeviceHubBus(),
    { simulatorEnabled: false },
  );

  @Module({
    controllers: [AgentWorkspaceController, VoiceDeviceController],
    providers: [
      { provide: AGENT_WORKSPACE_DATABASE, useValue: application },
      { provide: AGENT_SIP_CREDENTIALS, useValue: credentials },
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
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  t.after(async () => {
    await app.close();
    await owner.commandReceipt.deleteMany({ where: { tenantId } });
    await owner.agentVoiceDeviceEvent.deleteMany({ where: { tenantId } });
    await owner.agentSipCredential.deleteMany({ where: { tenantId } });
    await owner.agentWorkSessionLease.deleteMany({ where: { tenantId } });
    await owner.agentVoiceDevice.deleteMany({ where: { tenantId } });
    await owner.agentStateLog.deleteMany({ where: { tenantId } });
    await owner.user.deleteMany({ where: { tenantId } });
    await owner.tenant.delete({ where: { id: tenantId } });
  });
  const lease = async (userId: string) => {
    const id = randomUUID();
    const now = new Date();
    await owner.agentWorkSessionLease.create({
      data: {
        id,
        tenantId,
        userId,
        surface: 'workspace',
        acquiredAt: now,
        heartbeatAt: now,
        expiresAt: new Date(now.getTime() + 60 * 60_000),
      },
    });
    await owner.agentSipCredential.create({
      data: {
        workSessionLeaseId: id,
        tenantId,
        userId,
        extension: `7${Math.floor(Math.random() * 1e6)}`,
        sipDomain: `${tenantId}.t`,
        telephonyNodeId: 'fs-test',
        a1Hash: '0123456789abcdef0123456789abcdef',
        issuedAt: now,
      },
    });
    return id;
  };
  const device = async (userId: string, kind: 'desktop' | 'mobile' = 'desktop') => {
    const connectionId = randomUUID();
    const { deviceId } = await store.register(
      { tenantId, userId },
      {
        kind,
        label: 'Desk',
        appVersion: '1.0.0',
        capabilities: ['sip'],
        connectionId,
        correlationId: 'c',
      },
    );
    return { deviceId, connectionId };
  };
  const call = async (
    method: string,
    path: string,
    userId: string,
    body?: unknown,
    leaseId?: string,
  ) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tenantId}|${userId}`,
        ...(leaseId ? { 'x-work-session-lease-id': leaseId } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  return { tenantId, agent, mate, store, lease, device, call, owner };
}

test('the voice-device routes answer 404 when the Device Hub is off', async (t) => {
  const f = await setup(t, false);
  assert.equal((await f.call('GET', '/api/v1/workspace/agent/voice-devices', f.agent)).status, 404);
});

test('attach, AVAILABLE with a device, credential refusal for the browser and detach', async (t) => {
  const f = await setup(t);
  const leaseId = await f.lease(f.agent);
  const desk = await f.device(f.agent);
  const base = '/api/v1/workspace/agent';

  const listed = await f.call('GET', `${base}/voice-devices`, f.agent);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.devices.length, 1);
  assert.equal(listed.body.attachedDeviceId, null);
  assert.equal(listed.body.simulatorEnabled, false);
  // without a device the browser holds SIP as before
  assert.equal(
    (await f.call('GET', `${base}/sip-credentials`, f.agent, undefined, leaseId)).status,
    200,
  );

  const attach = await f.call(
    'PUT',
    `${base}/voice-devices/active`,
    f.agent,
    { deviceId: desk.deviceId, expectedDeviceId: null },
    leaseId,
  );
  assert.deepEqual(attach, { status: 200, body: { attachedDeviceId: desk.deviceId } });
  const refused = await f.call('GET', `${base}/sip-credentials`, f.agent, undefined, leaseId);
  assert.deepEqual([refused.status, refused.body.code], [409, 'VOICE_DEVICE_ATTACHED']);

  // the switch revoked the browser credential; recreate one as the device would get through the Hub
  await owner.agentSipCredential.update({
    where: { workSessionLeaseId: leaseId },
    data: { revokedAt: null },
  });
  const notReady = await f.call(
    'POST',
    `${base}/availability`,
    f.agent,
    { state: 'AVAILABLE' },
    leaseId,
  );
  assert.deepEqual([notReady.status, notReady.body.code], [409, 'VOICE_DEVICE_NOT_READY']);
  await f.store.seen({ tenantId: f.tenantId, userId: f.agent }, desk.deviceId, desk.connectionId, {
    sip: 'REGISTERED',
    microphone: 'READY',
    call: 'IDLE',
    muted: false,
  });
  const ready = await f.call(
    'POST',
    `${base}/availability`,
    f.agent,
    { state: 'AVAILABLE' },
    leaseId,
  );
  assert.equal(ready.status, 200, JSON.stringify(ready.body));

  const stale = await f.call(
    'DELETE',
    `${base}/voice-devices/active`,
    f.agent,
    { expectedDeviceId: randomUUID() },
    leaseId,
  );
  assert.deepEqual([stale.status, stale.body.code], [409, 'VOICE_DEVICE_CHANGED']);
  assert.equal(stale.body.attachedDeviceId, desk.deviceId);
  const detached = await f.call(
    'DELETE',
    `${base}/voice-devices/active`,
    f.agent,
    { expectedDeviceId: desk.deviceId },
    leaseId,
  );
  assert.deepEqual(detached, { status: 200, body: { attachedDeviceId: null } });
});

test('an Agent cannot attach, command or revoke another Agent device', async (t) => {
  const f = await setup(t);
  const mateLease = await f.lease(f.mate);
  const desk = await f.device(f.agent);
  const base = '/api/v1/workspace/agent/voice-devices';
  const attach = await f.call(
    'PUT',
    `${base}/active`,
    f.mate,
    { deviceId: desk.deviceId, expectedDeviceId: null },
    mateLease,
  );
  assert.deepEqual([attach.status, attach.body.code], [404, 'DEVICE_UNKNOWN']);
  const revoke = await f.call('POST', `${base}/${desk.deviceId}/revoke`, f.mate);
  assert.deepEqual([revoke.status, revoke.body.code], [404, 'DEVICE_UNKNOWN']);
  const command = await f.call(
    'POST',
    `${base}/commands`,
    f.mate,
    { commandId: randomUUID(), action: 'accept', interactionId: randomUUID() },
    mateLease,
  );
  assert.deepEqual([command.status, command.body.code], [409, 'DEVICE_NOT_ATTACHED']);
  const invalid = await f.call(
    'POST',
    `${base}/commands`,
    f.mate,
    { commandId: randomUUID(), action: 'hold', interactionId: randomUUID() },
    mateLease,
  );
  assert.equal(invalid.status, 400);
  const own = await f.call('POST', `${base}/${desk.deviceId}/revoke`, f.agent);
  assert.deepEqual(own, { status: 200, body: { revoked: true } });
  const list = await f.call('GET', base, f.agent);
  assert.deepEqual(list.body.devices, []);
});

test('#1112 push token: kept for the connected mobile only, and moved when the same phone signs in again', async (t) => {
  const { tenantId, agent, mate, store, device, owner } = await setup(t);
  const actor = { tenantId, userId: agent };
  const first = await device(agent, 'mobile');
  const desk = await device(agent);
  const token = 'fcm-token-1';
  assert.equal(await store.setPushToken(actor, first.deviceId, first.connectionId, token), true);
  // a stale connection, a desktop and another user's device cannot set one
  assert.equal(await store.setPushToken(actor, first.deviceId, randomUUID(), 'other'), false);
  assert.equal(await store.setPushToken(actor, desk.deviceId, desk.connectionId, 'desk'), false);
  const theirs = await device(mate, 'mobile');
  assert.equal(await store.setPushToken(actor, theirs.deviceId, theirs.connectionId, 'x'), false);
  // the phone signed in again as a new device: the token leaves the old one
  const second = await device(agent, 'mobile');
  assert.equal(await store.setPushToken(actor, second.deviceId, second.connectionId, token), true);
  const tokens = await owner.agentVoiceDevice.findMany({
    where: { tenantId },
    select: { id: true, pushToken: true },
  });
  const by = new Map(tokens.map((row) => [row.id, row.pushToken]));
  assert.equal(by.get(first.deviceId), null);
  assert.equal(by.get(second.deviceId), token);
  assert.equal(by.get(desk.deviceId), null);
  assert.equal(await store.setPushToken(actor, second.deviceId, second.connectionId, null), true);
});
