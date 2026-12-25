/**
 * E1.9 (#483) on real Postgres with the app role (`dcontact_app`, RLS):
 * overlapping lease 409, takeover when idle/busy, dropped while idle is released within 60 seconds, dropped during work stays,
 * a WS without a lease or with an old lease is rejected, and tenant A cannot see tenant B's lease
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  WorkspaceSessionGateway,
  WorkspaceSessionRegistry,
  WorkspaceSessionWebSocketAdapter,
  type VerifiedOidcClaims,
  type WorkspaceSessionSocket,
} from '@d-contact/workspace-session';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import { WORK_SESSION_LEASES, WorkSessionController } from './work-session-api.js';
import { WorkSessionLeases, type LeaseSignal } from './work-session.js';
import { VoiceDeviceStore } from './voice-device-store.js';
import { recordPostWrapupState } from './agent-not-ready.js';
import { syncAgentWebchatState, WEBCHAT_STATE_REASON } from '@d-contact/router';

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
  const [tenantId, userId, role = 'agent'] = token.split('|');
  const tenantSlug = `tenant-${tenantId}`;
  return {
    tenant_id: tenantId,
    tenant_slug: tenantSlug,
    organization: { [tenantSlug]: { tenant_id: [tenantId] } },
    dc_user_id: userId,
    sid: `session-${userId}`,
    exp: 2_000_000_000,
    realm_access: { roles: [role] },
  };
}

interface Fixture {
  tenantA: string;
  tenantB: string;
  agentA: string;
  agentB: string;
  queueA: string;
  leases: WorkSessionLeases;
  signals: Array<{ tenantId: string; userId: string; signal: LeaseSignal }>;
  advance(ms: number): void;
  now(): Date;
  /** a Device Hub device of agent A: connected (online) unless told otherwise */
  device(options?: { online?: boolean; revoked?: boolean; userId?: string }): Promise<string>;
  call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: any }>;
  interaction(
    state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP',
    channel?: 'VOICE' | 'WEBCHAT',
  ): Promise<string>;
}

async function setup(t: TestContext): Promise<Fixture> {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const agentA = randomUUID();
  const agentB = randomUUID();
  const queueA = randomUUID();
  await owner.tenant.createMany({
    data: [tenantA, tenantB].map((id) => ({
      id,
      name: `Lease ${id}`,
      slug: `lease-${id}`,
      sipDomain: `${id}.lease.test`,
    })),
  });
  await owner.user.createMany({
    data: [
      [agentA, tenantA],
      [agentB, tenantB],
    ].map(([id, tenantId]) => ({
      id: id!,
      tenantId: tenantId!,
      email: `agent-${id}@lease.test`,
      passwordHash: 'test',
      displayName: 'Agent',
      role: 'AGENT' as const,
    })),
  });
  await owner.queue.create({
    data: { id: queueA, tenantId: tenantA, name: 'Test queue', channels: ['VOICE'] },
  });
  let clock = Date.parse('2026-09-25T10:00:00.000Z');
  const signals: Fixture['signals'] = [];
  const leases = new WorkSessionLeases(application, {
    now: () => new Date(clock),
    signals: { signal: (tenantId, userId, signal) => signals.push({ tenantId, userId, signal }) },
    // E1.11: the host of an embedded surface must be in the allowlist — the lease tests use a fixed policy
    embedOrigins: {
      isEmbeddable: async (_tenantId, origin) => origin === 'https://crm.example.test',
    },
  });

  @Module({
    controllers: [WorkSessionController],
    providers: [
      { provide: WORK_SESSION_LEASES, useValue: leases },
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
    const tenants = [tenantA, tenantB];
    await owner.agentWorkSessionEvent.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentVoiceDeviceEvent.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentWorkSessionLease.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentVoiceDevice.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.tenantUiFlag.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.interactionEvent.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.interaction.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentStateLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.queue.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.tenant.deleteMany({ where: { id: { in: tenants } } });
  });

  return {
    tenantA,
    tenantB,
    agentA,
    agentB,
    queueA,
    leases,
    signals,
    advance: (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
    device: async (options = {}) => {
      const id = randomUUID();
      await owner.agentVoiceDevice.create({
        data: {
          tenantId: tenantA,
          id,
          userId: options.userId ?? agentA,
          kind: 'desktop',
          label: 'Test desktop',
          appVersion: '1.0.0',
          connectionId: options.online === false || options.revoked ? null : randomUUID(),
          connectedAt: options.online === false || options.revoked ? null : new Date(clock),
          lastSeenAt: new Date(clock),
          ...(options.revoked ? { revokedAt: new Date(clock) } : {}),
        },
      });
      return id;
    },
    call: async (method, path, token, body, headers = {}) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-correlation-id': 'corr-lease',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : undefined };
    },
    interaction: async (state, channel = 'VOICE') => {
      const id = randomUUID();
      await owner.$executeRaw(Prisma.sql`INSERT INTO interactions
        (id, tenant_id, channel, direction, state, queue_id, agent_id, external_id, offer_expires_at)
        VALUES (${id}::uuid, ${tenantA}::uuid, ${channel}::"ChannelType", 'INBOUND', ${state}::"InteractionStateType",
          ${queueA}::uuid, ${agentA}::uuid, ${`lease-${id}`},
          ${state === 'ASSIGNED' ? new Date(clock + 20_000) : null})`);
      return id;
    },
  };
}

const PATH = '/api/v1/me/work-session';

test('overlapping lease 409 + holder; takeover when idle returns a pending offer to the queue + audit; takeover/release during work 409', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual([first.body.ttlSeconds, first.body.heartbeatSeconds], [60, 20]);

  const held = await f.call('POST', PATH, token, {
    surface: 'embedded',
    hostOrigin: 'https://crm.example.test',
  });
  assert.equal(held.status, 409);
  assert.deepEqual(held.body.holder, {
    leaseId: first.body.leaseId,
    surface: 'workspace',
    hostOrigin: null,
    acquiredAt: first.body.acquiredAt,
    busy: false,
  });
  assert.equal(held.body.code, 'WORK_SESSION_HELD');

  // wrong input: embedded needs an https exact origin, other surfaces must not have an origin
  for (const body of [
    { surface: 'embedded' },
    { surface: 'embedded', hostOrigin: 'http://crm.example.test' },
    { surface: 'embedded', hostOrigin: 'https://crm.example.test/app' },
    { surface: 'embedded', hostOrigin: 'HTTPS://CRM.example.test' },
    { surface: 'workspace', hostOrigin: 'https://crm.example.test' },
    { surface: 'mobile' },
  ]) {
    const invalid = await f.call('POST', PATH, token, body);
    assert.deepEqual(
      [invalid.status, invalid.body.code],
      [400, 'VALIDATION_FAILED'],
      JSON.stringify(body),
    );
  }

  const stale = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: randomUUID(),
  });
  assert.deepEqual([stale.status, stale.body.code], [409, 'WORK_SESSION_CHANGED']);

  // a pending offer = not outstanding work → takeover allowed, and the offer returns to the queue
  const offer = await f.interaction('ASSIGNED');
  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'embedded',
    hostOrigin: 'https://crm.example.test',
    expectedLeaseId: first.body.leaseId,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.equal(moved.body.hostOrigin, 'https://crm.example.test');
  const requeued = await owner.interaction.findUniqueOrThrow({
    where: { id: offer },
    select: { state: true, agentId: true, requeueAt: true },
  });
  assert.deepEqual([requeued.state, requeued.agentId], ['QUEUED', null]);
  assert.ok(requeued.requeueAt);
  assert.deepEqual(
    f.signals.map((entry) => entry.signal),
    [{ type: 'lease.revoked', leaseId: first.body.leaseId, reason: 'takeover' }],
  );
  const audit = await owner.agentWorkSessionEvent.findMany({
    where: { tenantId: f.tenantA },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    audit.map((row) => [
      row.action,
      row.surface,
      row.previousSurface,
      row.requeuedInteractionCount,
    ]),
    [
      ['ACQUIRED', 'workspace', null, 0],
      ['TAKEOVER', 'embedded', 'workspace', 1],
    ],
  );

  // on a call: moving and releasing are forbidden
  await f.interaction('ACTIVE');
  const busy = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'workspace',
    expectedLeaseId: moved.body.leaseId,
  });
  assert.deepEqual(
    [busy.status, busy.body.code, busy.body.holder.busy],
    [409, 'WORK_SESSION_BUSY', true],
  );
  const release = await f.call('DELETE', PATH, token, undefined, {
    'x-work-session-lease-id': moved.body.leaseId,
  });
  assert.deepEqual([release.status, release.body.code], [409, 'WORK_SESSION_BUSY']);
});

test('release when idle = OFFLINE immediately; a lease of an old tab cannot release the new one', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const lease = (await f.call('POST', PATH, token, { surface: 'dphone' })).body;
  const wrong = await f.call('DELETE', PATH, token, undefined, {
    'x-work-session-lease-id': randomUUID(),
  });
  assert.deepEqual([wrong.status, wrong.body.code], [409, 'WORK_SESSION_CHANGED']);
  const released = await f.call('DELETE', PATH, token, undefined, {
    'x-work-session-lease-id': lease.leaseId,
  });
  assert.equal(released.status, 204);
  const state = await owner.agentStateLog.findFirstOrThrow({
    where: { tenantId: f.tenantA, userId: f.agentA },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.deepEqual([state.state, state.reason], ['OFFLINE', 'work_session_released']);
  assert.equal((await f.call('POST', PATH, token, { surface: 'workspace' })).status, 201);
});

test('an inactive account does not accept a routing offer and a heartbeat revokes its idle lease', async (t) => {
  const f = await setup(t);
  const actor = { tenantId: f.tenantA, userId: f.agentA };
  const lease = await f.leases.acquire(
    actor,
    { surface: 'workspace', hostOrigin: null },
    'disable-idle',
  );
  await owner.user.update({ where: { id: f.agentA }, data: { isActive: false } });
  assert.equal(await f.leases.isCurrent(actor, lease.leaseId), false);
  assert.deepEqual(await f.leases.heartbeat(actor, lease.leaseId), {
    status: 'REVOKED',
    reason: 'auth_revoked',
  });
  const released = await owner.agentWorkSessionLease.findUniqueOrThrow({
    where: { id: lease.leaseId },
  });
  assert.ok(released.releasedAt);
  assert.equal(released.releaseReason, 'auth_revoked');
  await assert.rejects(
    f.leases.acquire(actor, { surface: 'workspace', hostOrigin: null }, 'disabled-acquire'),
    /AGENT_NOT_FOUND/,
  );
});

test('an inactive account during work stops taking new work but its active lease is not cut before the work ends', async (t) => {
  const f = await setup(t);
  const actor = { tenantId: f.tenantA, userId: f.agentA };
  const lease = await f.leases.acquire(
    actor,
    { surface: 'workspace', hostOrigin: null },
    'disable-busy',
  );
  await f.interaction('ACTIVE');
  await owner.user.update({ where: { id: f.agentA }, data: { isActive: false } });
  assert.equal(await f.leases.isCurrent(actor, lease.leaseId), false);
  assert.deepEqual(await f.leases.heartbeat(actor, lease.leaseId), {
    status: 'REVOKED',
    reason: 'auth_revoked',
  });
  const retained = await owner.agentWorkSessionLease.findUniqueOrThrow({
    where: { id: lease.leaseId },
  });
  assert.equal(retained.releasedAt, null);
});

test('dropped while idle: released after 60 seconds; dropped during work: the lease stays until the work ends', async (t) => {
  const f = await setup(t);
  const actor = { tenantId: f.tenantA, userId: f.agentA };
  const idle = await f.leases.acquire(actor, { surface: 'workspace', hostOrigin: null }, 'c1');
  f.advance(59_000);
  assert.equal(await f.leases.sweep(), 0);
  assert.equal(await f.leases.isCurrent(actor, idle.leaseId), true);
  f.advance(2_000);
  assert.ok((await f.leases.sweep()) >= 1);
  assert.equal(await f.leases.isCurrent(actor, idle.leaseId), false);
  assert.deepEqual((await f.leases.heartbeat(actor, idle.leaseId)).status, 'EXPIRED');
  assert.deepEqual(f.signals.at(-1)?.signal, { type: 'lease.expired', leaseId: idle.leaseId });
  const offline = await owner.agentStateLog.findFirstOrThrow({
    where: { tenantId: f.tenantA, userId: f.agentA },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.equal(offline.reason, 'work_session_expired');

  // on a call: a heartbeat gap beyond the TTL is still the current lease and a returning heartbeat renews it
  const busyLease = await f.leases.acquire(actor, { surface: 'workspace', hostOrigin: null }, 'c2');
  const call = await f.interaction('ACTIVE');
  f.advance(5 * 60_000);
  await f.leases.sweep();
  assert.equal(await f.leases.isCurrent(actor, busyLease.leaseId), true);
  assert.equal((await f.leases.heartbeat(actor, busyLease.leaseId)).status, 'ACTIVE');
  // call ended + no more heartbeat → released when the TTL is up
  await owner.$executeRaw(
    Prisma.sql`UPDATE interactions SET state = 'COMPLETED' WHERE id = ${call}::uuid`,
  );
  f.advance(61_000);
  await f.leases.sweep();
  assert.equal(await f.leases.isCurrent(actor, busyLease.leaseId), false);
});

test('a lease that ran out while no API answered waits for its page after the start, but only then', async (t) => {
  const f = await setup(t);
  const actor = { tenantId: f.tenantA, userId: f.agentA };
  let clock = Date.parse('2026-12-25T10:00:00.000Z');
  const api = () => {
    const startedAt = new Date(clock);
    return new WorkSessionLeases(application, { now: () => new Date(clock), startedAt });
  };
  const take = (leases: WorkSessionLeases) =>
    leases.acquire(actor, { surface: 'workspace', hostOrigin: null }, 'recovery');
  const released = async (leaseId: string) =>
    (await owner.agentWorkSessionLease.findUniqueOrThrow({ where: { id: leaseId } })).releasedAt;

  const before = api();
  const lease = await take(before);
  clock += 100_000;
  const restarted = api();
  await restarted.sweep();
  assert.equal(await released(lease.leaseId), null);
  // new work is not sent to a page that is not back yet
  assert.equal(await restarted.isCurrent(actor, lease.leaseId), false);
  clock += 20_000;
  assert.equal((await restarted.heartbeat(actor, lease.leaseId)).status, 'ACTIVE');
  assert.equal(await restarted.isCurrent(actor, lease.leaseId), true);

  // it was back once: from here on it is as strict as ever, also within the recovery time
  clock += 61_000;
  await restarted.sweep();
  assert.ok(await released(lease.leaseId));

  // a normal run is as strict as before
  const usual = await take(restarted);
  clock += 61_000;
  assert.equal((await restarted.heartbeat(actor, usual.leaseId)).status, 'EXPIRED');

  // another place of the same Agent does not get the work by itself meanwhile, only by a confirmed move
  const old = await take(restarted);
  clock += 70_000;
  const again = api();
  assert.equal((await again.status(actor)).holder?.leaseId, old.leaseId);
  await assert.rejects(take(again), { code: 'WORK_SESSION_HELD' });
  const moved = await again.takeover(
    actor,
    { surface: 'workspace', hostOrigin: null, expectedLeaseId: old.leaseId },
    'recovery',
  );
  assert.ok(await released(old.leaseId));

  // the page comes back no more: closed once the recovery time is over
  clock += 70_000;
  const waiting = api();
  clock += 89_000;
  // ran out 99 s ago
  await waiting.sweep();
  assert.equal(await released(moved.leaseId), null);
  clock += 2_000;
  await waiting.sweep();
  assert.ok(await released(moved.leaseId));

  // the API was away for long: the page gave up, so the lease goes at once
  const last = await take(waiting);
  clock += 10 * 60_000;
  const late = api();
  await late.sweep();
  assert.ok(await released(last.leaseId));
});

test('tenant separation: A cannot see the lease of B and the lease id of B cannot be used with the identity of A', async (t) => {
  const f = await setup(t);
  const leaseB = await f.leases.acquire(
    { tenantId: f.tenantB, userId: f.agentB },
    { surface: 'workspace', hostOrigin: null },
    'c-b',
  );
  const visibleToA = await withTenantDatabaseTransaction(application, f.tenantA, (tx) =>
    tx.agentWorkSessionLease.count({ where: { id: leaseB.leaseId } }),
  );
  assert.equal(visibleToA, 0);
  const actorA = { tenantId: f.tenantA, userId: f.agentA };
  assert.equal(await f.leases.isCurrent(actorA, leaseB.leaseId), false);
  assert.equal((await f.leases.heartbeat(actorA, leaseB.leaseId)).status, 'EXPIRED');
  // the lease of B does not block A
  assert.equal(
    (await f.call('POST', PATH, `${f.tenantA}|${f.agentA}`, { surface: 'workspace' })).status,
    201,
  );
  // two requests at once: only one succeeds (partial unique index + row lock)
  const actorB = { tenantId: f.tenantB, userId: f.agentB };
  await f.leases.release(actorB, leaseB.leaseId, 'c-release');
  const results = await Promise.allSettled([
    f.leases.acquire(actorB, { surface: 'workspace', hostOrigin: null }, 'r1'),
    f.leases.acquire(actorB, { surface: 'dphone', hostOrigin: null }, 'r2'),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
});

class FakeSocket implements WorkspaceSessionSocket {
  sent: any[] = [];
  closed: [number, string] | null = null;
  send(message: string) {
    this.sent.push(JSON.parse(message));
  }
  close(code: number, reason: string) {
    this.closed = [code, reason];
  }
}

// #583: every tenant enforces the lease — a tenant may have no flag row at all and still gets 4409 when there is no lease
test('WS enforces the lease for every tenant: no lease/old lease = 4409; work is sent only to the socket holding the current lease', async (t) => {
  const f = await setup(t);
  const gateway = new WorkspaceSessionGateway(
    { verifyAccessToken: async (token) => claims(token) },
    new WorkspaceSessionRegistry(),
    { isActive: async () => true },
  );
  const adapter = new WorkspaceSessionWebSocketAdapter(gateway, undefined, undefined, f.leases);
  const token = `${f.tenantA}|${f.agentA}`;
  const connect = async (leaseId?: string, tabId = randomUUID()) => {
    const socket = new FakeSocket();
    await adapter.handle(socket, {
      type: 'auth:connect',
      accessToken: token,
      tabId,
      ...(leaseId ? { leaseId } : {}),
    });
    return socket;
  };

  assert.deepEqual((await connect()).closed, [4409, 'work session lease required']);
  assert.deepEqual((await connect(randomUUID())).closed, [4409, 'work session lease required']);

  const actor = { tenantId: f.tenantA, userId: f.agentA };
  const first = await f.leases.acquire(actor, { surface: 'workspace', hostOrigin: null }, 'w1');
  const holder = await connect(first.leaseId);
  assert.equal(holder.closed, null);
  assert.equal(holder.sent[0].session.routingEnabled, true);
  // a supervisor who is not an agent can connect to see live data but does not receive work
  const supervisorSocket = new FakeSocket();
  await adapter.handle(supervisorSocket, {
    type: 'auth:connect',
    accessToken: `${f.tenantA}|${randomUUID()}|supervisor`,
    tabId: 'sup',
  });
  assert.equal(supervisorSocket.closed, null);
  assert.equal(supervisorSocket.sent[0].session.routingEnabled, false);

  const offer = {
    type: 'routing.offered' as const,
    tenantId: f.tenantA,
    userId: f.agentA,
    interactionId: randomUUID(),
  };
  assert.equal(await adapter.deliverRoutingEvent(offer), 1);

  // heartbeat renews; takeover from a new place → the old one gets lease.revoked and no more work
  await adapter.handle(holder, { type: 'lease:heartbeat', leaseId: first.leaseId });
  assert.equal(holder.sent.at(-1).type, 'lease.active');
  const moved = await f.leases.takeover(
    actor,
    { surface: 'embedded', hostOrigin: 'https://crm.example.test', expectedLeaseId: first.leaseId },
    'w2',
  );
  for (const { tenantId, userId, signal } of f.signals) {
    await adapter.signalLease(tenantId, userId, signal);
  }
  assert.deepEqual(holder.sent.at(-1), {
    type: 'lease.revoked',
    leaseId: first.leaseId,
    reason: 'takeover',
  });
  const embedded = await connect(moved.leaseId);
  assert.equal(await adapter.deliverRoutingEvent({ ...offer, interactionId: randomUUID() }), 1);
  assert.equal(embedded.sent.filter((message) => message.type === 'routing.offered').length, 1);
  assert.equal(holder.sent.filter((message) => message.type === 'routing.offered').length, 1);
  // an old lease cannot be renewed (a stuck client)
  assert.deepEqual((await connect(first.leaseId)).closed, [4409, 'work session lease required']);
});

test('E1.12/#583: GET status — always enforced + holder (surface, start time, has work); expired while idle = no holder', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const empty = await f.call('GET', PATH, token);
  assert.deepEqual([empty.status, empty.body], [200, { enforced: true, holder: null }]);

  const lease = (await f.call('POST', PATH, token, { surface: 'dphone' })).body;
  const held = await f.call('GET', PATH, token);
  assert.deepEqual(held.body, {
    enforced: true,
    holder: {
      leaseId: lease.leaseId,
      surface: 'dphone',
      hostOrigin: null,
      acquiredAt: lease.acquiredAt,
      busy: false,
    },
  });
  await f.interaction('ACTIVE');
  assert.equal((await f.call('GET', PATH, token)).body.holder.busy, true);
  // tenant B does not see the lease of A
  assert.deepEqual((await f.call('GET', PATH, `${f.tenantB}|${f.agentB}`)).body, {
    enforced: true,
    holder: null,
  });
  // a role other than agent cannot read
  assert.equal((await f.call('GET', PATH, `${f.tenantA}|${f.agentA}|supervisor`)).status, 403);

  // idle and silent beyond the TTL: no holder is shown even though the sweeper has not closed it yet
  await owner.$executeRaw(
    Prisma.sql`UPDATE interactions SET state = 'COMPLETED' WHERE tenant_id = ${f.tenantA}::uuid`,
  );
  f.advance(61_000);
  assert.equal((await f.call('GET', PATH, token)).body.holder, null);
});

test('E1.11: embedded needs an origin in the allowlist — not in it = 403 EMBED_ORIGIN_NOT_ALLOWED', async (t) => {
  const f = await setup(t);
  const denied = await f.call('POST', PATH, `${f.tenantA}|${f.agentA}`, {
    surface: 'embedded',
    hostOrigin: 'https://other.example.test',
  });
  assert.deepEqual([denied.status, denied.body.code], [403, 'EMBED_ORIGIN_NOT_ALLOWED']);
});

test('#1340 C1: a reloaded embed gets its own lease back on a call; other places and other origins do not', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const body = { surface: 'embedded', hostOrigin: 'https://crm.example.test' };
  const first = await f.call('POST', PATH, token, body);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  await f.interaction('ACTIVE');

  // without the lease id the reloaded page is a stranger while the call lives
  const stranger = await f.call('POST', PATH, token, body);
  assert.deepEqual([stranger.status, stranger.body.code], [409, 'WORK_SESSION_HELD']);
  // a lease id that is not the open one, or a bad one, never resumes
  const wrong = await f.call('POST', PATH, token, { ...body, resumeLeaseId: randomUUID() });
  assert.deepEqual([wrong.status, wrong.body.code], [409, 'WORK_SESSION_HELD']);
  const malformed = await f.call('POST', PATH, token, { ...body, resumeLeaseId: 'x' });
  assert.deepEqual([malformed.status, malformed.body.code], [400, 'VALIDATION_FAILED']);
  // the same lease id from another surface does not resume either
  const workspace = await f.call('POST', PATH, token, {
    surface: 'workspace',
    resumeLeaseId: first.body.leaseId,
  });
  assert.deepEqual([workspace.status, workspace.body.code], [409, 'WORK_SESSION_HELD']);
  // what a reloaded page really sees first: the status names its own busy lease as the holder
  const status = await f.call('GET', PATH, token);
  assert.deepEqual(
    [status.body.holder.leaseId, status.body.holder.surface, status.body.holder.busy],
    [first.body.leaseId, 'embedded', true],
  );

  f.advance(30_000);
  const resumed = await f.call('POST', PATH, token, { ...body, resumeLeaseId: first.body.leaseId });
  assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
  assert.equal(resumed.body.leaseId, first.body.leaseId);
  assert.equal(resumed.body.acquiredAt, first.body.acquiredAt);
  assert.ok(Date.parse(resumed.body.expiresAt) > Date.parse(first.body.expiresAt));
  const open = await owner.agentWorkSessionLease.count({
    where: { tenantId: f.tenantA, userId: f.agentA, releasedAt: null },
  });
  assert.equal(open, 1);
});

test('#1340 C1: an idle embed lease that ran out is not revived by resume', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const body = { surface: 'embedded', hostOrigin: 'https://crm.example.test' };
  const first = await f.call('POST', PATH, token, body);
  f.advance(61_000);
  const again = await f.call('POST', PATH, token, { ...body, resumeLeaseId: first.body.leaseId });
  assert.equal(again.status, 201);
  assert.notEqual(again.body.leaseId, first.body.leaseId);
});

test('#1340 a lapsed lease with only wrap-ups left (chats) can be taken over by the same user; the wrap-ups stay with the agent', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  const chatA = await f.interaction('WRAPUP', 'WEBCHAT');
  const chatB = await f.interaction('WRAPUP', 'WEBCHAT');

  // heartbeat still fresh: work blocks the move as before
  const fresh = await f.call('GET', PATH, token);
  assert.deepEqual(fresh.body.holder, {
    leaseId: first.body.leaseId,
    surface: 'workspace',
    hostOrigin: null,
    acquiredAt: first.body.acquiredAt,
    busy: true,
    wrapupCount: 2,
  });
  const blocked = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: first.body.leaseId,
  });
  assert.deepEqual([blocked.status, blocked.body.code], [409, 'WORK_SESSION_BUSY']);

  // the heartbeat ran out hours ago: the holder is shown as lapsed and movable, and the sweeper leaves the lease alone
  f.advance(3 * 60 * 60_000);
  await f.leases.sweep();
  const lapsed = await f.call('GET', PATH, token);
  assert.deepEqual(
    [
      lapsed.body.holder.busy,
      lapsed.body.holder.lapsed,
      lapsed.body.holder.takeoverable,
      lapsed.body.holder.wrapupCount,
    ],
    [true, true, true, 2],
  );
  const acquire = await f.call('POST', PATH, token, { surface: 'dphone' });
  assert.deepEqual([acquire.status, acquire.body.code], [409, 'WORK_SESSION_HELD']);
  assert.equal(acquire.body.holder.takeoverable, true);

  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: first.body.leaseId,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.equal(moved.body.surface, 'dphone');
  assert.deepEqual(
    f.signals.map((entry) => entry.signal),
    [{ type: 'lease.revoked', leaseId: first.body.leaseId, reason: 'takeover' }],
  );

  // the wrap-ups are untouched and now belong to the new place (the new holder reports them)
  const rows = await owner.interaction.findMany({
    where: { id: { in: [chatA, chatB] } },
    select: { state: true, agentId: true },
  });
  assert.deepEqual(
    rows.map((row) => [row.state, row.agentId]),
    [
      ['WRAPUP', f.agentA],
      ['WRAPUP', f.agentA],
    ],
  );
  const now = await f.call('GET', PATH, token);
  assert.deepEqual(
    [now.body.holder.leaseId, now.body.holder.surface, now.body.holder.wrapupCount],
    [moved.body.leaseId, 'dphone', 2],
  );
  assert.equal(now.body.holder.lapsed, undefined);

  // audit: the takeover row and a trace on each wrap-up, without personal data
  const audit = await owner.agentWorkSessionEvent.findMany({
    where: { tenantId: f.tenantA, action: 'TAKEOVER' },
    select: { surface: true, previousSurface: true, previousLeaseId: true },
  });
  assert.deepEqual(audit, [
    { surface: 'dphone', previousSurface: 'workspace', previousLeaseId: first.body.leaseId },
  ]);
  const traces = await owner.interactionEvent.findMany({
    where: { tenantId: f.tenantA, type: 'interaction.wrapup_moved' },
    select: { interactionId: true, payload: true },
  });
  assert.deepEqual(traces.map((row) => row.interactionId).sort(), [chatA, chatB].sort());
  assert.deepEqual(traces[0]!.payload, {
    reason: 'lapsed_lease_takeover',
    previousLeaseId: first.body.leaseId,
    previousSurface: 'workspace',
    surface: 'dphone',
  });
  // the old place's heartbeat late is told it was moved
  assert.deepEqual(
    await f.leases.heartbeat({ tenantId: f.tenantA, userId: f.agentA }, first.body.leaseId),
    {
      status: 'REVOKED',
      reason: 'takeover',
    },
  );
});

test('#1340 a lapsed lease with a call or chat still active is not taken over, wrap-ups or not', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  await f.interaction('WRAPUP', 'WEBCHAT');
  await f.interaction('ACTIVE');
  f.advance(3 * 60 * 60_000);
  const status = await f.call('GET', PATH, token);
  assert.deepEqual(
    [status.body.holder.busy, status.body.holder.lapsed, status.body.holder.takeoverable],
    [true, true, undefined],
  );
  const refused = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: first.body.leaseId,
  });
  assert.deepEqual([refused.status, refused.body.code], [409, 'WORK_SESSION_BUSY']);
  assert.equal(
    (await owner.agentWorkSessionLease.findUniqueOrThrow({ where: { id: first.body.leaseId } }))
      .releasedAt,
    null,
  );
  assert.deepEqual(
    await owner.interactionEvent.count({
      where: { tenantId: f.tenantA, type: 'interaction.wrapup_moved' },
    }),
    0,
  );
});

test('#1340 a holder that is idle and fresh still moves after confirming (no wrap-up trace)', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  const status = await f.call('GET', PATH, token);
  assert.equal(status.body.holder.takeoverable, undefined);
  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: first.body.leaseId,
  });
  assert.equal(moved.status, 201);
  assert.equal(
    await owner.interactionEvent.count({
      where: { tenantId: f.tenantA, type: 'interaction.wrapup_moved' },
    }),
    0,
  );
});

test('#1340 taking over a lapsed lease also returns a pending offer to the queue and keeps the wrap-ups', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  const chat = await f.interaction('WRAPUP', 'WEBCHAT');
  const offer = await f.interaction('ASSIGNED');
  f.advance(60 * 60_000);
  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: first.body.leaseId,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  const rows = await owner.interaction.findMany({
    where: { id: { in: [chat, offer] } },
    select: { id: true, state: true, agentId: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.deepEqual([byId.get(chat)!.state, byId.get(chat)!.agentId], ['WRAPUP', f.agentA]);
  assert.deepEqual([byId.get(offer)!.state, byId.get(offer)!.agentId], ['QUEUED', null]);
});

test('#1340 takeover of a lapsed lease carries the taking surface device: attached at once, the later attach of that device keeps the agent Ready', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  await owner.agentStateLog.create({
    data: { tenantId: f.tenantA, userId: f.agentA, state: 'AVAILABLE', reason: 'test' },
  });
  await f.interaction('WRAPUP', 'WEBCHAT');
  f.advance(60 * 60_000);
  const device = await f.device();
  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'dphone',
    expectedLeaseId: first.body.leaseId,
    voiceDeviceId: device,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  const lease = await owner.agentWorkSessionLease.findUniqueOrThrow({
    where: { id: moved.body.leaseId },
  });
  assert.equal(lease.voiceDeviceId, device);
  const attached = await owner.agentVoiceDeviceEvent.findMany({
    where: { tenantId: f.tenantA, deviceId: device },
    select: { action: true, leaseId: true },
  });
  assert.deepEqual(attached, [{ action: 'ATTACHED', leaseId: moved.body.leaseId }]);

  // the surface then asks to attach the same device: nothing changes, so the agent is not made Not Ready
  const store = new VoiceDeviceStore(application, {
    sipCredentials: {} as never,
    now: () => f.now(),
  });
  const actor = { tenantId: f.tenantA, userId: f.agentA };
  const same = await store.attach(actor, {
    leaseId: moved.body.leaseId,
    deviceId: device,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  assert.equal(same.attachedDeviceId, device);
  const latest = await owner.agentStateLog.findFirstOrThrow({
    where: { tenantId: f.tenantA, userId: f.agentA },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.deepEqual([latest.state, latest.reason], ['AVAILABLE', 'test']);

  // a lease that already has a device still cannot switch it during work
  const another = await f.device();
  await f.interaction('WRAPUP');
  await assert.rejects(
    store.attach(actor, {
      leaseId: moved.body.leaseId,
      deviceId: another,
      expectedDeviceId: device,
      correlationId: 'c2',
    }),
    (error: { code?: string }) => error.code === 'VOICE_DEVICE_BUSY',
  );
});

test('#1340 a device that cannot serve, the workspace surface or a malformed id never attach and never break the move', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const other = randomUUID();
  await owner.user.create({
    data: {
      id: other,
      tenantId: f.tenantA,
      email: `other-${other}@lease.test`,
      passwordHash: 'test',
      displayName: 'Other',
      role: 'AGENT',
    },
  });
  // a device of another tenant with the same shape
  const foreign = randomUUID();
  await owner.agentVoiceDevice.create({
    data: {
      tenantId: f.tenantB,
      id: foreign,
      userId: f.agentB,
      kind: 'desktop',
      label: 'Foreign',
      appVersion: '1.0.0',
      connectionId: randomUUID(),
      connectedAt: f.now(),
      lastSeenAt: f.now(),
    },
  });
  t.after(async () => {
    await owner.agentVoiceDevice.deleteMany({ where: { id: foreign } });
  });
  const unusable = [
    await f.device({ online: false }),
    await f.device({ revoked: true }),
    await f.device({ userId: other }),
    foreign,
  ];
  let lease = (await f.call('POST', PATH, token, { surface: 'workspace' })).body.leaseId as string;
  await f.interaction('WRAPUP', 'WEBCHAT');
  for (const device of unusable) {
    f.advance(60 * 60_000);
    const moved = await f.call('POST', `${PATH}/takeover`, token, {
      surface: 'dphone',
      expectedLeaseId: lease,
      voiceDeviceId: device,
    });
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
    lease = moved.body.leaseId;
    const row = await owner.agentWorkSessionLease.findUniqueOrThrow({ where: { id: lease } });
    assert.equal(row.voiceDeviceId, null, device);
  }
  for (const bad of [null, 'not-a-uuid', 7]) {
    const refused = await f.call('POST', `${PATH}/takeover`, token, {
      surface: 'dphone',
      expectedLeaseId: lease,
      voiceDeviceId: bad,
    });
    assert.deepEqual([refused.status, refused.body.code], [400, 'VALIDATION_FAILED']);
  }
  const refused = await f.call('POST', `${PATH}/takeover`, token, {
    surface: 'workspace',
    expectedLeaseId: lease,
    voiceDeviceId: await f.device(),
  });
  assert.deepEqual([refused.status, refused.body.code], [400, 'VALIDATION_FAILED']);
});

test('#1340 an embedded surface carries its device the same way; an idle takeover (no wrap-ups) leaves the attach to the normal flow', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const embed = { surface: 'embedded', hostOrigin: 'https://crm.example.test' };
  const idle = await f.call('POST', PATH, token, { surface: 'workspace' });
  const idleMove = await f.call('POST', `${PATH}/takeover`, token, {
    ...embed,
    expectedLeaseId: idle.body.leaseId,
    voiceDeviceId: await f.device(),
  });
  assert.equal(idleMove.status, 201, JSON.stringify(idleMove.body));
  assert.equal(
    (await owner.agentWorkSessionLease.findUniqueOrThrow({ where: { id: idleMove.body.leaseId } }))
      .voiceDeviceId,
    null,
    'no wrap-ups moved: the device attaches afterwards and the agent waits for its SIP registration',
  );

  await f.interaction('WRAPUP', 'WEBCHAT');
  f.advance(60 * 60_000);
  const device = await f.device();
  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    ...embed,
    expectedLeaseId: idleMove.body.leaseId,
    voiceDeviceId: device,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.equal(
    (await owner.agentWorkSessionLease.findUniqueOrThrow({ where: { id: moved.body.leaseId } }))
      .voiceDeviceId,
    device,
  );
});

test('#1340 a move that leaves the voice device behind makes a Ready agent Not Ready', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const embed = { surface: 'embedded', hostOrigin: 'https://crm.example.test' };
  const latest = () =>
    owner.agentStateLog.findFirstOrThrow({
      where: { tenantId: f.tenantA, userId: f.agentA },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      select: { state: true, reason: true },
    });
  const ready = () =>
    owner.agentStateLog.create({
      data: { tenantId: f.tenantA, userId: f.agentA, state: 'AVAILABLE', reason: 'test' },
    });
  const first = await f.call('POST', PATH, token, embed);
  await ready();

  // nothing to leave behind: a move from a lease without a device keeps the state
  const plain = await f.call('POST', `${PATH}/takeover`, token, {
    ...embed,
    expectedLeaseId: first.body.leaseId,
  });
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  assert.deepEqual(await latest(), { state: 'AVAILABLE', reason: 'test' });

  await owner.agentWorkSessionLease.update({
    where: { id: plain.body.leaseId },
    data: { voiceDeviceId: await f.device() },
  });
  const moved = await f.call('POST', `${PATH}/takeover`, token, {
    ...embed,
    expectedLeaseId: plain.body.leaseId,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.deepEqual(await latest(), { state: 'BREAK', reason: 'voice_device_changed' });

  // an offer returned to the queue does not make the agent available on a lease that cannot ring
  await owner.agentWorkSessionLease.update({
    where: { id: moved.body.leaseId },
    data: { voiceDeviceId: await f.device() },
  });
  await ready();
  await f.interaction('ASSIGNED');
  const offered = await f.call('POST', `${PATH}/takeover`, token, {
    ...embed,
    expectedLeaseId: moved.body.leaseId,
  });
  assert.equal(offered.status, 201, JSON.stringify(offered.body));
  assert.deepEqual(await latest(), { state: 'BREAK', reason: 'voice_device_changed' });
});

test('#1340 wrap-ups moved without the voice device leave the agent Not Ready after they are saved', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const actor = { tenantId: f.tenantA, userId: f.agentA };
  const save = (id: string, absent = false) =>
    withTenantDatabaseTransaction(application, f.tenantA, async (tx) => {
      await tx.interaction.update({ where: { id }, data: { state: 'COMPLETED' } });
      return recordPostWrapupState(tx, f.tenantA, f.agentA, absent, id);
    });
  const move = async (from: string, carry = false) => {
    f.advance(60 * 60_000);
    // the device reports now, after the clock moved
    const voiceDeviceId = carry ? await f.device() : undefined;
    const moved = await f.call('POST', `${PATH}/takeover`, token, {
      surface: voiceDeviceId ? 'dphone' : 'workspace',
      expectedLeaseId: from,
      ...(voiceDeviceId ? { voiceDeviceId } : {}),
    });
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
    return moved.body.leaseId as string;
  };
  const holdDevice = async (leaseId: string) =>
    owner.agentWorkSessionLease.update({
      where: { id: leaseId },
      data: { voiceDeviceId: await f.device() },
    });
  const latest = () =>
    owner.agentStateLog.findFirstOrThrow({
      where: actor,
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      select: { state: true, reason: true },
    });

  // a lapsed lease with a device and two wrap-ups moves twice to places without one
  const first = (await f.call('POST', PATH, token, { surface: 'dphone' })).body.leaseId as string;
  await holdDevice(first);
  const calls = [await f.interaction('WRAPUP'), await f.interaction('WRAPUP')];
  let lease = await move(await move(first));
  for (const id of calls) {
    assert.deepEqual(await save(id), { state: 'BREAK' });
    assert.deepEqual(await latest(), { state: 'BREAK', reason: 'voice_device_changed' });
  }

  // the device is carried (#1350): Ready as before
  await holdDevice(lease);
  const carried = await f.interaction('WRAPUP');
  lease = await move(lease, true);
  assert.deepEqual(await save(carried), { state: 'AVAILABLE' });

  // work the server closed by itself keeps its own reason
  await holdDevice(lease);
  const closed = await f.interaction('WRAPUP');
  lease = await move(lease);
  assert.deepEqual(await save(closed, true), { state: 'BREAK' });
  assert.deepEqual(await latest(), { state: 'BREAK', reason: 'wrapup_auto_closed' });

  // a moved chat: the state web chat owns ends Not Ready too
  await holdDevice(lease);
  const chat = await f.interaction('WRAPUP', 'WEBCHAT');
  lease = await move(lease);
  await owner.agentStateLog.create({
    data: { ...actor, state: 'ACW', reason: WEBCHAT_STATE_REASON },
  });
  await withTenantDatabaseTransaction(application, f.tenantA, async (tx) => {
    // closed without the result form, which this test is not about
    await tx.interaction.update({ where: { id: chat }, data: { agentId: null } });
    await syncAgentWebchatState(tx, f.tenantA, f.agentA, {
      workCompleted: true,
      interactionId: chat,
    });
  });
  assert.deepEqual(await latest(), { state: 'BREAK', reason: 'voice_device_changed' });

  // wrap-ups moved from a lease that never had a device are not affected
  await owner.agentWorkSessionLease.update({
    where: { id: lease },
    data: { voiceDeviceId: null },
  });
  const plain = await f.interaction('WRAPUP');
  await move(lease);
  assert.deepEqual(await save(plain), { state: 'AVAILABLE' });
});

test('#1340 a device that disconnects while the takeover waits for the agent lock is not attached', async (t) => {
  const f = await setup(t);
  const token = `${f.tenantA}|${f.agentA}`;
  const first = await f.call('POST', PATH, token, { surface: 'workspace' });
  await f.interaction('WRAPUP', 'WEBCHAT');
  f.advance(60 * 60_000);
  const device = await f.device();
  // the Hub's disconnect takes the Agent lock first; the takeover must read the device only after it
  let takeover: ReturnType<typeof f.call> | undefined;
  await owner.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${f.agentA}::uuid FOR NO KEY UPDATE`;
    takeover = f.call('POST', `${PATH}/takeover`, token, {
      surface: 'dphone',
      expectedLeaseId: first.body.leaseId,
      voiceDeviceId: device,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await tx.agentVoiceDevice.update({
      where: { tenantId_id: { tenantId: f.tenantA, id: device } },
      data: { connectionId: null, connectedAt: null },
    });
  });
  const moved = await takeover!;
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.equal(
    (await owner.agentWorkSessionLease.findUniqueOrThrow({ where: { id: moved.body.leaseId } }))
      .voiceDeviceId,
    null,
  );
});
