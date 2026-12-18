import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { AgentWorkspaceController, AGENT_WORKSPACE_DATABASE } from './agent-workspace-api.js';
import {
  AGENT_SIP_CREDENTIALS,
  DatabaseAgentSipCredentialService,
} from './agent-sip-credentials.js';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';
import { WorkSessionLeases } from './work-session.js';
import { EmbedOriginService } from './embed-origins.js';

async function fixture(context: TestContext) {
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
  const actor = { tenantId: randomUUID(), userId: randomUUID() };
  const foreign = { tenantId: randomUUID(), userId: randomUUID() };
  const tenantIds = [actor.tenantId, foreign.tenantId];
  await owner.tenant.createMany({
    data: tenantIds.map((tenantId) => ({
      id: tenantId,
      name: `Availability ${tenantId}`,
      slug: `availability-${tenantId}`,
      sipDomain: `${tenantId}.availability.test`,
    })),
  });
  await owner.user.createMany({
    data: [actor, foreign].map(({ tenantId, userId }) => ({
      id: userId,
      tenantId,
      email: `${userId}@example.invalid`,
      displayName: 'Availability test pair',
      passwordHash: '!TEST_ONLY',
      role: 'AGENT',
      extension: '1101',
    })),
  });
  const leases = new WorkSessionLeases(application);
  const sip = new DatabaseAgentSipCredentialService(
    application,
    [
      {
        telephonyNodeId: 'availability-test',
        wssUrl: 'wss://example.invalid',
        directoryPassword: 'test-only',
      },
    ],
    [],
  );
  const lease = await leases.acquire(actor, { surface: 'workspace', hostOrigin: null }, 'test');
  await sip.issue({ ...actor, workSessionLeaseId: lease.leaseId });
  const claims = ({ tenantId, userId }: typeof actor, role = 'agent') => ({
    tenant_id: tenantId,
    tenant_slug: `availability-${tenantId}`,
    organization: { [`availability-${tenantId}`]: { tenant_id: [tenantId] } },
    dc_user_id: userId,
    sid: `session-${userId}`,
    exp: 2_000_000_000,
    realm_access: { roles: [role] },
  });
  @Module({
    controllers: [AgentWorkspaceController],
    providers: [
      { provide: AGENT_WORKSPACE_DATABASE, useValue: application },
      { provide: AGENT_SIP_CREDENTIALS, useValue: sip },
      {
        provide: OIDC_ACCESS_TOKEN_VERIFIER,
        useValue: {
          verifyAccessToken: async (token: string) => {
            if (token === 'actor') return claims(actor);
            if (token === 'admin') return claims(actor, 'admin');
            if (token === 'foreign') return claims(foreign);
            throw new Error('invalid token');
          },
        },
      },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      { provide: GATEWAY_DIAGNOSTICS, useValue: { write() {} } },
      OidcGlobalGuard,
    ],
  })
  class AvailabilityModule {}
  const app = await NestFactory.create(AvailabilityModule, { logger: false });
  app.useGlobalGuards(app.get(OidcGlobalGuard));
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  context.after(async () => {
    await app.close();
    await owner.interactionEvent.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.interaction.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.queue.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.agentSipCredential.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.agentWorkSessionEvent.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.agentWorkSessionLease.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.agentStateLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.commandReceipt.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.tenantEmbedOriginAuditEvent.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.tenantEmbedOrigin.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.tenantUiFlag.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.agentAfterWorkState.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.tenantAgentPolicy.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.tenantPlanBinding.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.user.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await owner.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  const available = (
    leaseId: string | undefined = lease.leaseId,
    token = 'actor',
    body: unknown = { state: 'AVAILABLE' },
  ) =>
    fetch(`${baseUrl}/api/v1/workspace/agent/availability`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        connection: 'close',
        'content-type': 'application/json',
        ...(leaseId ? { 'x-work-session-lease-id': leaseId } : {}),
      },
      body: JSON.stringify(body),
    });
  const snapshot = async (token = 'actor') => {
    const response = await fetch(`${baseUrl}/api/v1/workspace/agent/snapshot`, {
      headers: { authorization: `Bearer ${token}`, connection: 'close' },
    });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      agent: {
        state: string;
        stateSince: string | null;
        reasonCode: string | null;
        changedBy: string;
        changedByName?: string | null;
        changeNote?: string | null;
        afterWork: { state: string; reasonCode?: string };
      };
      interaction: { state: string } | null;
    };
  };
  const call = (path: string, method = 'GET', body?: unknown, token = 'actor') =>
    fetch(`${baseUrl}/api/v1/workspace/agent/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        connection: 'close',
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { owner, application, actor, foreign, leases, sip, lease, available, snapshot, call };
}

test('an agent opens for calls with their own lease and the snapshot confirms AVAILABLE from the server', async (context) => {
  const state = await fixture(context);
  const response = await state.available(state.lease.leaseId, 'actor', {
    state: 'AVAILABLE',
    tenantId: state.foreign.tenantId,
    userId: state.foreign.userId,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: 'AVAILABLE' });
  assert.equal((await state.snapshot()).agent.state, 'AVAILABLE');
  assert.equal((await state.snapshot('foreign')).agent.state, 'OFFLINE');
});

test('no/wrong lease or another request state must not open for calls', async (context) => {
  const state = await fixture(context);
  assert.equal((await state.available('')).status, 400);
  assert.equal((await state.available('invalid')).status, 400);
  assert.equal((await state.available(randomUUID())).status, 403);
  assert.equal((await state.available(state.lease.leaseId, 'foreign')).status, 403);
  assert.equal(
    (await state.available(state.lease.leaseId, 'actor', { state: 'BUSY' })).status,
    400,
  );
  // #937 Not Ready must have a reason (#1329: unless the tenant allows none), and AVAILABLE/OFFLINE must not have one
  assert.equal(
    (await state.available(state.lease.leaseId, 'actor', { state: 'BREAK' })).status,
    422,
  );
  assert.equal(
    (
      await state.available(state.lease.leaseId, 'actor', {
        state: 'OFFLINE',
        reasonCode: 'LUNCH',
      })
    ).status,
    400,
  );
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

test('a role that is not agent and an invalid token must not open for calls', async (context) => {
  const state = await fixture(context);
  assert.equal((await state.available(state.lease.leaseId, 'admin')).status, 403);
  assert.equal((await state.available(state.lease.leaseId, 'invalid-token')).status, 401);
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

test('an expired/released/taken-over lease does not open AVAILABLE', async (context) => {
  const state = await fixture(context);
  await state.owner.agentWorkSessionLease.update({
    where: { id: state.lease.leaseId },
    data: {
      acquiredAt: new Date(Date.now() - 120_000),
      heartbeatAt: new Date(Date.now() - 90_000),
      expiresAt: new Date(Date.now() - 60_000),
    },
  });
  assert.equal((await state.available()).status, 403);
  await state.leases.release(state.actor, state.lease.leaseId, 'test-release');
  assert.equal((await state.available()).status, 403);
  const replacement = await state.leases.acquire(
    state.actor,
    { surface: 'workspace', hostOrigin: null },
    'test-acquire',
  );
  await state.sip.issue({ ...state.actor, workSessionLeaseId: replacement.leaseId });
  await state.leases.takeover(
    state.actor,
    { surface: 'dphone', hostOrigin: null, expectedLeaseId: replacement.leaseId },
    'test-takeover',
  );
  assert.equal((await state.available(replacement.leaseId)).status, 403);
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

test('a credential that is revoked or not yet issued must not open for calls', async (context) => {
  const state = await fixture(context);
  await state.owner.agentSipCredential.update({
    where: { workSessionLeaseId: state.lease.leaseId },
    data: { revokedAt: new Date() },
  });
  const revoked = await state.available();
  assert.equal(revoked.status, 409);
  assert.deepEqual(await revoked.json(), { code: 'AGENT_SIP_NOT_READY' });
  await state.owner.agentSipCredential.delete({
    where: { workSessionLeaseId: state.lease.leaseId },
  });
  assert.equal((await state.available()).status, 409);
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

for (const busyState of ['ASSIGNED', 'ACTIVE', 'WRAPUP'] as const) {
  test(`VOICE ${busyState} must not change the agent back to AVAILABLE`, async (context) => {
    const state = await fixture(context);
    const queue = await state.owner.queue.create({
      data: { tenantId: state.actor.tenantId, name: 'Busy test', channels: ['VOICE'] },
    });
    await state.owner.interaction.create({
      data: {
        tenantId: state.actor.tenantId,
        agentId: state.actor.userId,
        queueId: queue.id,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: busyState,
      },
    });
    const response = await state.available();
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code: 'WORK_SESSION_BUSY' });
    assert.equal((await state.snapshot()).interaction?.state, busyState);
    assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
  });
}

test('a repeated command and a race with release do not wake the agent after the lease is lost', async (context) => {
  const state = await fixture(context);
  assert.equal((await state.available()).status, 200);
  assert.equal((await state.available()).status, 200);
  const audit = await withTenantDatabaseTransaction(
    state.application,
    state.actor.tenantId,
    (transaction) =>
      transaction.agentStateLog.findMany({
        where: { tenantId: state.actor.tenantId, userId: state.actor.userId, state: 'AVAILABLE' },
        select: { actorUserId: true },
      }),
  );
  assert.deepEqual(audit, [{ actorUserId: state.actor.userId }]);
  let leaseId = state.lease.leaseId;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const [response] = await Promise.all([
      state.available(leaseId),
      state.leases.release(state.actor, leaseId, 'test-race'),
    ]);
    assert.ok([200, 403].includes(response.status));
    assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
    assert.equal((await state.available(leaseId)).status, 403);
    if (attempt < 4) {
      const lease = await state.leases.acquire(
        state.actor,
        { surface: 'workspace', hostOrigin: null },
        'test-acquire',
      );
      leaseId = lease.leaseId;
      await state.sip.issue({ ...state.actor, workSessionLeaseId: leaseId });
    }
  }
});

test('a takeover that commits while a request waits for the lock causes the old lease to be rejected', async (context) => {
  const state = await fixture(context);
  let unlock!: () => void;
  let locked!: () => void;
  const gate = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const blocker = state.owner.$transaction(async (transaction) => {
    await transaction.$queryRaw(
      Prisma.sql`SELECT id FROM users WHERE id = ${state.actor.userId}::uuid FOR NO KEY UPDATE`,
    );
    locked();
    await gate;
  });
  await ready;
  // the takeover now takes the Agent lock before the lease (#1340, as availability does), so both wait for the lock; the
  // takeover asks first and the lock queue is first come first served, so the request with the old lease runs after it
  const takeover = state.leases.takeover(
    state.actor,
    { surface: 'dphone', hostOrigin: null, expectedLeaseId: state.lease.leaseId },
    'test-race-takeover',
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pending = state.available();
  await new Promise((resolve) => setTimeout(resolve, 300));
  unlock();
  await blocker;
  await takeover;
  assert.equal((await pending).status, 403);
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

test('an embedded origin/flag that is disabled must not open for calls even though the lease and SIP have not expired', async (context) => {
  const state = await fixture(context);
  await state.leases.release(state.actor, state.lease.leaseId, 'test-release');
  await state.owner.tenantUiFlag.create({
    data: {
      tenantId: state.actor.tenantId,
      flagKey: 'dphone.embed.enabled',
      enabled: true,
      reason: 'Test',
      updatedByActor: 'test',
    },
  });
  const origins = new EmbedOriginService(state.application);
  const origin = await origins.create(
    state.actor,
    { origin: 'https://crm.example.test', label: 'Test' },
    'test-origin',
  );
  const embeddedLeases = new WorkSessionLeases(state.application, { embedOrigins: origins });
  const lease = await embeddedLeases.acquire(
    state.actor,
    { surface: 'embedded', hostOrigin: origin.origin },
    'test-acquire',
  );
  await state.sip.issue({ ...state.actor, workSessionLeaseId: lease.leaseId });
  assert.equal((await state.available(lease.leaseId)).status, 200);
  await state.owner.tenantPlanBinding.create({
    data: {
      tenantId: state.actor.tenantId,
      planCode: 'growth',
      planVersion: 1,
      snapshotDigest: '0'.repeat(64),
      entitlements: { module_api_cti: false },
      provisioningRequestId: randomUUID(),
    },
  });
  assert.equal((await state.available(lease.leaseId)).status, 403);
  await state.owner.tenantPlanBinding.update({
    where: { tenantId: state.actor.tenantId },
    data: { entitlements: { module_api_cti: true } },
  });
  await state.owner.tenantUiFlag.update({
    where: {
      tenantId_flagKey: { tenantId: state.actor.tenantId, flagKey: 'dphone.embed.enabled' },
    },
    data: { enabled: false },
  });
  assert.equal((await state.available(lease.leaseId)).status, 403);
  await state.owner.tenantUiFlag.update({
    where: {
      tenantId_flagKey: { tenantId: state.actor.tenantId, flagKey: 'dphone.embed.enabled' },
    },
    data: { enabled: true },
  });
  await origins.remove(
    state.actor,
    origin.id,
    { expectedRevision: origin.revision },
    'test-remove',
  );
  assert.equal((await state.available(lease.leaseId)).status, 403);
});

test('a release that starts its transaction before AVAILABLE but commits later must see the latest OFFLINE', async (context) => {
  const state = await fixture(context);
  let resume!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const delayedDatabase = new Proxy(state.application, {
    get(target, property) {
      if (property === '$transaction')
        return (work: (transaction: Prisma.TransactionClient) => Promise<unknown>) =>
          target.$transaction(async (transaction) => {
            await transaction.$queryRaw(Prisma.sql`SELECT now()`);
            started();
            await gate;
            return work(transaction);
          });
      return Reflect.get(target, property);
    },
  });
  const release = new WorkSessionLeases(delayedDatabase).release(
    state.actor,
    state.lease.leaseId,
    'test-commit-order',
  );
  await ready;
  try {
    assert.equal((await state.available()).status, 200);
  } finally {
    resume();
  }
  await release;
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

// ─── #937 the Agent own Not Ready / Offline, the tenant reasons and the after-work state ───

test('#937 Not Ready with a tenant reason: the snapshot has the reason, start time and who changed it, and the reason is counted as used', async (context) => {
  const state = await fixture(context);
  const before = Date.now();
  const response = await state.available(state.lease.leaseId, 'actor', {
    state: 'BREAK',
    reasonCode: 'LUNCH',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: 'BREAK', reasonCode: 'LUNCH' });
  const { agent } = await state.snapshot();
  assert.equal(agent.state, 'BREAK');
  assert.equal(agent.reasonCode, 'LUNCH');
  assert.equal(agent.changedBy, 'AGENT');
  assert.ok(agent.stateSince && Date.parse(agent.stateSince) >= before - 5_000);
  assert.deepEqual(agent.afterWork, { state: 'AVAILABLE' });

  const [used] = await withTenantDatabaseTransaction(
    state.owner,
    state.actor.tenantId,
    (tx) =>
      tx.$queryRaw<{ used: boolean }[]>`SELECT first_used_at IS NOT NULL AS used
      FROM tenant_not_ready_reasons WHERE tenant_id=${state.actor.tenantId}::uuid AND code='LUNCH'`,
  );
  assert.equal(used?.used, true);

  // a repeated command adds no log; changing the reason adds a new log
  await state.available(state.lease.leaseId, 'actor', { state: 'BREAK', reasonCode: 'LUNCH' });
  await state.available(state.lease.leaseId, 'actor', { state: 'BREAK', reasonCode: 'MEETING' });
  const logs = await state.owner.agentStateLog.findMany({
    where: { tenantId: state.actor.tenantId, userId: state.actor.userId },
    select: { state: true, reasonCode: true, actorUserId: true },
    orderBy: { id: 'asc' },
  });
  assert.deepEqual(
    logs.map((log) => [log.state, log.reasonCode, log.actorUserId === state.actor.userId]),
    [
      ['BREAK', 'LUNCH', true],
      ['BREAK', 'MEETING', true],
    ],
  );
  assert.equal((await state.snapshot('foreign')).agent.reasonCode, null);
});

test('#937 a closed or nonexistent reason is rejected, and the list for the Agent has only the open ones in order', async (context) => {
  const state = await fixture(context);
  await withTenantDatabaseTransaction(
    state.owner,
    state.actor.tenantId,
    (tx) =>
      tx.$executeRaw`UPDATE tenant_not_ready_reasons SET is_active = false
      WHERE tenant_id=${state.actor.tenantId}::uuid AND code='MEETING'`,
  );
  for (const reasonCode of ['MEETING', 'GHOST']) {
    const response = await state.available(state.lease.leaseId, 'actor', {
      state: 'BREAK',
      reasonCode,
    });
    assert.equal(response.status, 422);
    assert.equal(((await response.json()) as { code: string }).code, 'NOT_READY_REASON_INACTIVE');
  }
  const listed = await state.call('not-ready-reasons');
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get('cache-control'), 'no-store');
  const { reasons } = (await listed.json()) as { reasons: { code: string; labelTh: string }[] };
  assert.deepEqual(
    reasons.map((reason) => reason.code),
    ['BREAK', 'LUNCH', 'TRAINING', 'COACHING', 'BACK_OFFICE', 'PERSONAL'],
  );
  assert.equal(reasons[0]?.labelTh, 'พักสั้น'); // allow-thai: default reason label seeded by the migration
  assert.equal((await state.call('not-ready-reasons', 'GET', undefined, 'admin')).status, 403);
  assert.equal((await state.snapshot()).agent.state, 'OFFLINE');
});

test('#937 Offline and Not Ready need no SIP credential but still need to hold their own lease, and cannot change during work', async (context) => {
  const state = await fixture(context);
  await state.owner.agentSipCredential.updateMany({
    where: { tenantId: state.actor.tenantId },
    data: { revokedAt: new Date() },
  });
  assert.equal(
    (await state.available(state.lease.leaseId, 'actor', { state: 'BREAK', reasonCode: 'BREAK' }))
      .status,
    200,
  );
  assert.equal(
    (await state.available(state.lease.leaseId, 'actor', { state: 'OFFLINE' })).status,
    200,
  );
  const { agent } = await state.snapshot();
  assert.equal(agent.state, 'OFFLINE');
  assert.equal(agent.reasonCode, null);
  assert.equal((await state.available(randomUUID(), 'actor', { state: 'OFFLINE' })).status, 403);
  assert.equal((await state.available(state.lease.leaseId, 'actor')).status, 409);

  const queue = await state.owner.queue.create({
    data: { tenantId: state.actor.tenantId, name: 'Busy test #937', channels: ['VOICE'] },
  });
  await state.owner.interaction.create({
    data: {
      tenantId: state.actor.tenantId,
      agentId: state.actor.userId,
      queueId: queue.id,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
    },
  });
  for (const body of [{ state: 'BREAK', reasonCode: 'LUNCH' }, { state: 'OFFLINE' }]) {
    const response = await state.available(state.lease.leaseId, 'actor', body);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code: 'WORK_SESSION_BUSY' });
  }
});

test('#1329 Not Ready without a reason only where the tenant allows it, the Agent own state is not a cooldown', async (context) => {
  const state = await fixture(context);
  const { tenantId } = state.actor;
  const refused = async (response: Response) => {
    assert.equal(response.status, 422);
    assert.equal(((await response.json()) as { code: string }).code, 'NOT_READY_REASON_REQUIRED');
  };
  // the default: a reason is required, as before
  await refused(await state.available(state.lease.leaseId, 'actor', { state: 'BREAK' }));
  await refused(await state.call('after-work', 'PUT', { state: 'BREAK' }));
  assert.equal(
    ((await (await state.call('not-ready-reasons')).json()) as { reasonRequired: boolean })
      .reasonRequired,
    true,
  );

  await state.owner.tenantAgentPolicy.create({ data: { tenantId, notReadyReasonRequired: false } });
  assert.equal(
    ((await (await state.call('not-ready-reasons')).json()) as { reasonRequired: boolean })
      .reasonRequired,
    false,
  );
  const response = await state.available(state.lease.leaseId, 'actor', { state: 'BREAK' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: 'BREAK' });
  const agent = (await state.snapshot()).agent;
  assert.equal(agent.state, 'BREAK');
  assert.equal(agent.reasonCode, null);
  // the Workspace tells it from a router cooldown by who set it
  assert.equal((agent as { changedBy?: string }).changedBy, 'AGENT');

  // a router cooldown is a Not Ready without a reason too, and ends by itself: asking for one makes it the Agent's own
  await state.owner.agentStateLog.create({
    data: { tenantId, userId: state.actor.userId, state: 'BREAK', reason: 'cooldown:test' },
  });
  assert.equal(
    (await state.available(state.lease.leaseId, 'actor', { state: 'BREAK' })).status,
    200,
  );
  const latest = await state.owner.agentStateLog.findFirst({
    where: { tenantId, userId: state.actor.userId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.equal(latest?.reason, 'agent_self_not_ready');
  assert.equal(latest?.actorUserId, state.actor.userId);
  assert.equal((await state.snapshot()).agent.changedBy, 'AGENT');

  const set = await state.call('after-work', 'PUT', { state: 'BREAK' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { afterWork: { state: 'BREAK' } });
  assert.deepEqual((await state.snapshot()).agent.afterWork, { state: 'BREAK' });
  // a reason that is closed is still refused for what it is
  assert.equal(
    (await state.call('after-work', 'PUT', { state: 'BREAK', reasonCode: 'GHOST' })).status,
    422,
  );
});

test('#937 after-work state: set during a call, kept on the server, used once when saving the wrap-up, then returns to the default', async (context) => {
  const state = await fixture(context);
  const set = await state.call('after-work', 'PUT', { state: 'BREAK', reasonCode: 'LUNCH' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { afterWork: { state: 'BREAK', reasonCode: 'LUNCH' } });
  assert.deepEqual((await state.snapshot()).agent.afterWork, {
    state: 'BREAK',
    reasonCode: 'LUNCH',
  });
  assert.equal((await state.call('after-work', 'PUT', { state: 'OFFLINE' })).status, 400);
  assert.equal(
    (await state.call('after-work', 'PUT', { state: 'BREAK', reasonCode: 'GHOST' })).status,
    422,
  );

  const queue = await state.owner.queue.create({
    data: { tenantId: state.actor.tenantId, name: 'After-work test', channels: ['VOICE'] },
  });
  const wrapup = async () => {
    const interaction = await state.owner.interaction.create({
      data: {
        tenantId: state.actor.tenantId,
        agentId: state.actor.userId,
        queueId: queue.id,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'WRAPUP',
      },
    });
    const response = await state.call(`interactions/${interaction.id}/wrapup`, 'POST', {
      disposition: 'RESOLVED',
      commandId: randomUUID(),
    });
    assert.equal(response.status, 201);
  };
  await wrapup();
  let { agent } = await state.snapshot();
  assert.equal(agent.state, 'BREAK');
  assert.equal(agent.reasonCode, 'LUNCH');
  assert.deepEqual(agent.afterWork, { state: 'AVAILABLE' });

  // not set = Ready, and after setting it can be changed back to Ready
  await state.call('after-work', 'PUT', { state: 'BREAK', reasonCode: 'TRAINING' });
  await state.call('after-work', 'PUT', { state: 'AVAILABLE' });
  await wrapup();
  ({ agent } = await state.snapshot());
  assert.equal(agent.state, 'AVAILABLE');
  assert.equal(agent.reasonCode, null);
});

test('#937 a Supervisor forces the state → the snapshot says the Supervisor changed it, with the name and the reason entered', async (context) => {
  const state = await fixture(context);
  const supervisorId = randomUUID();
  await state.owner.user.create({
    data: {
      id: supervisorId,
      tenantId: state.actor.tenantId,
      email: `${supervisorId}@example.invalid`,
      displayName: 'Team supervisor test',
      passwordHash: '!TEST_ONLY',
      role: 'SUPERVISOR',
    },
  });
  await state.owner.agentStateLog.create({
    data: {
      tenantId: state.actor.tenantId,
      userId: state.actor.userId,
      state: 'BREAK',
      reason: 'Urgent team meeting',
      actorUserId: supervisorId,
    },
  });
  const { agent } = await state.snapshot();
  assert.equal(agent.state, 'BREAK');
  assert.equal(agent.changedBy, 'SUPERVISOR');
  assert.equal(agent.changedByName, 'Team supervisor test');
  assert.equal(agent.changeNote, 'Urgent team meeting');
  await state.owner.agentStateLog.deleteMany({ where: { tenantId: state.actor.tenantId } });
  await state.owner.user.delete({ where: { id: supervisorId } });
});
