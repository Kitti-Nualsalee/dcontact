/**
 * #1100 (ADR-039) on real Postgres with the app role (`dcontact_app`, RLS): voice device registration, the active
 * voice device of a lease, command planning, device loss and tenant/user isolation
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { AgentSipCredentialService } from './agent-sip-credentials.js';
import { configuredAgentSipCredentialService } from './agent-sip-credentials.js';
import { VoiceDeviceError, VoiceDeviceStore, voiceDeviceReady } from './voice-device-store.js';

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

const READY = { sip: 'REGISTERED', microphone: 'READY', call: 'IDLE', muted: false } as const;

async function rejects(work: Promise<unknown>, code: string) {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof VoiceDeviceError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

async function setup(t: TestContext) {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const agentA = randomUUID();
  const mateA = randomUUID();
  const agentB = randomUUID();
  const queueA = randomUUID();
  await owner.tenant.createMany({
    data: [tenantA, tenantB].map((id) => ({
      id,
      name: `Device ${id}`,
      slug: `device-${id}`,
      sipDomain: `${id}.device.test`,
    })),
  });
  await owner.user.createMany({
    data: [
      [agentA, tenantA],
      [mateA, tenantA],
      [agentB, tenantB],
    ].map(([id, tenantId]) => ({
      id: id!,
      tenantId: tenantId!,
      email: `agent-${id}@device.test`,
      passwordHash: 'test',
      displayName: 'Agent',
      role: 'AGENT' as const,
    })),
  });
  await owner.queue.create({
    data: { id: queueA, tenantId: tenantA, name: 'Device queue', channels: ['VOICE'] },
  });
  let clock = Date.now();
  const flushed: string[] = [];
  const issued: string[] = [];
  const sipCredentials = {
    issue: async (input: { workSessionLeaseId: string }) => {
      issued.push(input.workSessionLeaseId);
      return { leaseId: input.workSessionLeaseId } as never;
    },
  } as unknown as AgentSipCredentialService;
  const options = {
    sipCredentials,
    sipRegistrations: {
      flush: (registration: { workSessionLeaseId: string }) =>
        flushed.push(registration.workSessionLeaseId),
    },
    now: () => new Date(clock),
  };
  const store = new VoiceDeviceStore(application, options);

  t.after(async () => {
    const tenants = [tenantA, tenantB];
    await owner.commandReceipt.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.phoneCall.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.cgDecisionLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentVoiceDeviceEvent.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentSipCredential.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentWorkSessionLease.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentVoiceDevice.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.interaction.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.agentStateLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.queue.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.tenantPlanBinding.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.tenant.deleteMany({ where: { id: { in: tenants } } });
  });

  const me = { tenantId: tenantA, userId: agentA };
  return {
    owner,
    tenantA,
    tenantB,
    agentA,
    mateA,
    agentB,
    me,
    store,
    /** a store of an API process that starts now */
    restart: () => new VoiceDeviceStore(application, { ...options, startedAt: new Date(clock) }),
    flushed,
    issued,
    advance: (ms: number) => {
      clock += ms;
    },
    register: async (
      actor = me,
      input: Partial<Parameters<VoiceDeviceStore['register']>[1]> = {},
    ) => {
      const connectionId = randomUUID();
      const result = await store.register(actor, {
        kind: 'desktop',
        label: 'Desk PC',
        appVersion: '1.0.0',
        capabilities: ['sip'],
        connectionId,
        correlationId: 'corr-device',
        ...input,
      });
      return { ...result, connectionId };
    },
    lease: async (actor = me) => {
      const id = randomUUID();
      const now = new Date(clock);
      await owner.agentWorkSessionLease.create({
        data: {
          id,
          tenantId: actor.tenantId,
          userId: actor.userId,
          surface: 'workspace',
          acquiredAt: now,
          heartbeatAt: now,
          expiresAt: new Date(clock + 60 * 60_000),
        },
      });
      return id;
    },
    credential: async (leaseId: string) => {
      await owner.agentSipCredential.create({
        data: {
          workSessionLeaseId: leaseId,
          tenantId: tenantA,
          userId: agentA,
          extension: `9${Math.floor(Math.random() * 1e6)}`,
          sipDomain: `${tenantA}.device.test`,
          telephonyNodeId: 'fs-test',
          a1Hash: '0123456789abcdef0123456789abcdef',
          issuedAt: new Date(clock),
        },
      });
    },
    interaction: async (state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP', agentId = agentA) => {
      const id = randomUUID();
      await owner.$executeRaw(Prisma.sql`INSERT INTO interactions
        (id, tenant_id, channel, direction, state, queue_id, agent_id, external_id)
        VALUES (${id}::uuid, ${tenantA}::uuid, 'VOICE', 'INBOUND', ${state}::"InteractionStateType",
          ${queueA}::uuid, ${agentId}::uuid, ${`device-${id}`})`);
      return id;
    },
    state: async (state: 'AVAILABLE' | 'BREAK' | 'OFFLINE', userId = agentA) => {
      await owner.agentStateLog.create({
        data: { tenantId: tenantA, userId, state, reason: 'test', startedAt: new Date() },
      });
    },
    latestState: async (userId = agentA) =>
      owner.agentStateLog.findFirst({
        where: { tenantId: tenantA, userId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        select: { state: true, reason: true },
      }),
    audit: async () =>
      (
        await owner.agentVoiceDeviceEvent.findMany({
          where: { tenantId: tenantA },
          orderBy: { occurredAt: 'asc' },
          select: { action: true },
        })
      ).map((row) => row.action),
  };
}

test('a device registers once and reconnects with its id; other users, kinds and revoked devices are refused', async (t) => {
  const f = await setup(t);
  const first = await f.register();
  assert.equal(first.attachedLeaseId, null);
  const again = await f.register(f.me, { deviceId: first.deviceId, label: 'Renamed' });
  assert.equal(again.deviceId, first.deviceId);
  const row = await owner.agentVoiceDevice.findFirstOrThrow({
    where: { tenantId: f.tenantA, id: first.deviceId },
  });
  assert.equal(row.label, 'Renamed');
  assert.equal(row.connectionId, again.connectionId);

  await rejects(
    f.register({ tenantId: f.tenantA, userId: f.mateA }, { deviceId: first.deviceId }),
    'DEVICE_UNKNOWN',
  );
  await rejects(
    f.register({ tenantId: f.tenantB, userId: f.agentB }, { deviceId: first.deviceId }),
    'DEVICE_UNKNOWN',
  );
  await rejects(
    f.register(f.me, { deviceId: first.deviceId, kind: 'mobile' }),
    'DEVICE_KIND_CHANGED',
  );
  await f.store.revoke(f.me, first.deviceId, 'corr-revoke');
  await rejects(f.register(f.me, { deviceId: first.deviceId }), 'DEVICE_REVOKED');
  assert.deepEqual(await f.audit(), ['REGISTERED', 'REVOKED']);
});

test('an Agent has at most ten active devices', async (t) => {
  const f = await setup(t);
  for (let index = 0; index < 10; index += 1) await f.register();
  await rejects(f.register(), 'DEVICE_LIMIT');
  const { devices, deviceLimit } = await f.store.list(f.me);
  assert.equal(devices.length, deviceLimit);
  // revoking one makes room for a new device
  await f.store.revoke(f.me, devices[0]!.deviceId, 'corr-limit');
  await f.register();
});

test('RLS keeps another tenant from seeing the devices', async (t) => {
  const f = await setup(t);
  await f.register();
  const seen = await withTenantDatabaseTransaction(application, f.tenantB, (tx) =>
    tx.agentVoiceDevice.count({ where: {} }),
  );
  assert.equal(seen, 0);
  const own = await withTenantDatabaseTransaction(application, f.tenantA, (tx) =>
    tx.agentVoiceDevice.count({ where: {} }),
  );
  assert.equal(own, 1);
  await assert.rejects(
    withTenantDatabaseTransaction(
      application,
      f.tenantA,
      (tx) => tx.$executeRaw`DELETE FROM agent_voice_devices WHERE tenant_id = ${f.tenantA}::uuid`,
    ),
  );
});

test('attaching makes an AVAILABLE Agent not ready, revokes the lease credential and needs the current device to switch', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const phone = await f.register(f.me, { kind: 'mobile', label: 'Phone' });
  const leaseId = await f.lease();
  await f.credential(leaseId);
  await f.state('AVAILABLE');

  const attached = await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'corr-attach',
  });
  assert.deepEqual(attached, { attachedDeviceId: desk.deviceId, previousDeviceId: null });
  assert.deepEqual(f.flushed, [leaseId]);
  assert.ok(
    (await owner.agentSipCredential.findUniqueOrThrow({ where: { workSessionLeaseId: leaseId } }))
      .revokedAt,
  );
  assert.deepEqual(await f.latestState(), { state: 'BREAK', reason: 'voice_device_changed' });

  // the same device again is a no-op
  assert.deepEqual(
    await f.store.attach(f.me, {
      leaseId,
      deviceId: desk.deviceId,
      expectedDeviceId: null,
      correlationId: 'corr-again',
    }),
    { attachedDeviceId: desk.deviceId, previousDeviceId: desk.deviceId },
  );
  await rejects(
    f.store.attach(f.me, {
      leaseId,
      deviceId: phone.deviceId,
      expectedDeviceId: null,
      correlationId: 'corr-stale',
    }),
    'VOICE_DEVICE_CHANGED',
  );
  const switched = await f.store.attach(f.me, {
    leaseId,
    deviceId: phone.deviceId,
    expectedDeviceId: desk.deviceId,
    correlationId: 'corr-switch',
  });
  assert.deepEqual(switched, { attachedDeviceId: phone.deviceId, previousDeviceId: desk.deviceId });
  assert.deepEqual(await f.audit(), ['REGISTERED', 'REGISTERED', 'ATTACHED', 'SWITCHED']);
  const listed = await f.store.list(f.me);
  assert.equal(listed.attachedDeviceId, phone.deviceId);
  assert.equal(listed.leaseId, leaseId);
  assert.deepEqual(
    listed.devices.map((device) => [device.label, device.attached, device.online]).sort(),
    [
      ['Desk PC', false, true],
      ['Phone', true, true],
    ],
  );
});

test('attaching is refused during voice work, for an offline device, another user device or another lease', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const leaseId = await f.lease();
  const mate = await f.register({ tenantId: f.tenantA, userId: f.mateA });
  await rejects(
    f.store.attach(f.me, {
      leaseId,
      deviceId: mate.deviceId,
      expectedDeviceId: null,
      correlationId: 'c',
    }),
    'DEVICE_UNKNOWN',
  );
  await rejects(
    f.store.attach(
      { tenantId: f.tenantA, userId: f.mateA },
      { leaseId, deviceId: mate.deviceId, expectedDeviceId: null, correlationId: 'c' },
    ),
    'WORK_SESSION_CHANGED',
  );
  const ringing = await f.interaction('ASSIGNED');
  await rejects(
    f.store.attach(f.me, {
      leaseId,
      deviceId: desk.deviceId,
      expectedDeviceId: null,
      correlationId: 'c',
    }),
    'VOICE_DEVICE_BUSY',
  );
  await owner.interaction.update({ where: { id: ringing }, data: { state: 'COMPLETED' } });
  await f.store.disconnected(f.me, desk.deviceId, desk.connectionId, 'c');
  await rejects(
    f.store.attach(f.me, {
      leaseId,
      deviceId: desk.deviceId,
      expectedDeviceId: null,
      correlationId: 'c',
    }),
    'DEVICE_OFFLINE',
  );
  const reconnected = await f.register(f.me, { deviceId: desk.deviceId });
  f.advance(46_000);
  await rejects(
    f.store.attach(f.me, {
      leaseId,
      deviceId: reconnected.deviceId,
      expectedDeviceId: null,
      correlationId: 'c',
    }),
    'DEVICE_OFFLINE',
  );
});

test('commands: accept needs a ringing call, one accept or reject at a time, hangup needs an active call', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const leaseId = await f.lease();
  const base = {
    leaseId,
    interactionId: randomUUID(),
    commandId: randomUUID(),
    correlationId: 'c',
  };
  await rejects(f.store.planCommand(f.me, { ...base, action: 'accept' }), 'DEVICE_NOT_ATTACHED');
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await rejects(f.store.planCommand(f.me, { ...base, action: 'accept' }), 'INTERACTION_NOT_FOUND');
  const others = await f.interaction('ASSIGNED', f.mateA);
  await rejects(
    f.store.planCommand(f.me, { ...base, interactionId: others, action: 'accept' }),
    'INTERACTION_NOT_FOUND',
  );

  const ringing = await f.interaction('ASSIGNED');
  await rejects(
    f.store.planCommand(f.me, { ...base, interactionId: ringing, action: 'hangup' }),
    'INTERACTION_NOT_ACTIVE',
  );
  // accept and reject sent at the same moment: exactly one is reserved
  const accept = { ...base, interactionId: ringing, action: 'accept' as const };
  const reject = { ...accept, commandId: randomUUID(), action: 'reject' as const };
  const raced = await Promise.allSettled([
    f.store.planCommand(f.me, accept),
    f.store.planCommand(f.me, reject),
  ]);
  assert.equal(raced.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = raced.find((item) => item.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as VoiceDeviceError).code, 'COMMAND_IN_PROGRESS');
  const winner = raced[0]!.status === 'fulfilled' ? accept : reject;
  // a retry of the same command while it waits for the device is refused, not sent twice
  await rejects(f.store.planCommand(f.me, winner), 'COMMAND_IN_PROGRESS');
  // no answer from the device does not count: another try is allowed
  await f.store.recordCommand(f.me, winner.commandId, {
    commandId: winner.commandId,
    outcome: 'NO_ACK',
  });
  const retry = { ...accept, commandId: randomUUID() };
  assert.deepEqual(await f.store.planCommand(f.me, retry), { deviceId: desk.deviceId });
  assert.deepEqual(
    await f.store.recordCommand(f.me, retry.commandId, {
      commandId: retry.commandId,
      outcome: 'APPLIED',
    }),
    { commandId: retry.commandId, outcome: 'APPLIED' },
  );
  // a result is written once
  assert.deepEqual(
    await f.store.recordCommand(f.me, retry.commandId, {
      commandId: retry.commandId,
      outcome: 'NO_ACK',
    }),
    { commandId: retry.commandId, outcome: 'APPLIED' },
  );
  // after a result, a later accept or reject replays it
  const late = { ...reject, commandId: randomUUID() };
  assert.deepEqual((await f.store.planCommand(f.me, late)).replay, {
    commandId: retry.commandId,
    result: { commandId: retry.commandId, outcome: 'APPLIED' },
  });
  await rejects(f.store.planCommand(f.me, { ...retry, action: 'hangup' }), 'COMMAND_ID_REUSED');
  await rejects(
    f.store.planCommand({ tenantId: f.tenantA, userId: f.mateA }, retry),
    'COMMAND_ID_REUSED',
  );

  const active = await f.interaction('ACTIVE');
  const hangup = {
    ...base,
    commandId: randomUUID(),
    interactionId: active,
    action: 'hangup' as const,
  };
  // a device that is gone can still have its call ended by the server, but not be told to mute
  await f.store.disconnected(f.me, desk.deviceId, desk.connectionId, 'c');
  assert.deepEqual(await f.store.planCommand(f.me, hangup), { deviceId: desk.deviceId });
  await rejects(
    f.store.planCommand(f.me, { ...hangup, commandId: randomUUID(), action: 'mute' }),
    'DEVICE_OFFLINE',
  );
  assert.deepEqual(await f.audit(), [
    'REGISTERED',
    'ATTACHED',
    'COMMAND_SENT',
    'COMMAND_SENT',
    'COMMAND_SENT',
  ]);
});

test('a lost voice device makes an idle AVAILABLE Agent not ready but leaves a call alone', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const leaseId = await f.lease();
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await f.state('AVAILABLE');
  assert.equal(await f.store.disconnected(f.me, desk.deviceId, desk.connectionId, 'c'), true);
  assert.deepEqual(await f.latestState(), { state: 'BREAK', reason: 'voice_device_lost' });
  // a stale connection id changes nothing
  assert.equal(await f.store.disconnected(f.me, desk.deviceId, desk.connectionId, 'c'), false);

  const back = await f.register(f.me, { deviceId: desk.deviceId });
  assert.equal(back.attachedLeaseId, leaseId);
  await f.state('AVAILABLE');
  await f.interaction('ACTIVE');
  f.advance(46_000);
  assert.deepEqual(await f.store.sweep().then((lost) => lost.map((item) => item.deviceId)), [
    desk.deviceId,
  ]);
  assert.equal((await f.latestState())?.state, 'AVAILABLE');
  assert.deepEqual(await f.audit(), ['REGISTERED', 'ATTACHED', 'LOST']);
});

test('after an API restart a device has time to reconnect before the Agent is made not ready', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const leaseId = await f.lease();
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await f.state('AVAILABLE');
  const swept = async (store: VoiceDeviceStore) =>
    (await store.sweep())
      .filter((item) => item.tenantId === f.tenantA)
      .map((item) => item.deviceId);

  // the API was away for a minute: the device is past its timeout but had nothing to talk to
  f.advance(60_000);
  const restarted = f.restart();
  f.advance(30_000);
  assert.deepEqual(await swept(restarted), []);
  assert.equal((await f.latestState())?.state, 'AVAILABLE');

  // it came back, then went silent while the API was up: the usual timeout applies, recovery time or not
  assert.equal((await restarted.seen(f.me, desk.deviceId, desk.connectionId)).held, true);
  f.advance(46_000);
  assert.deepEqual(await swept(restarted), [desk.deviceId]);
  assert.deepEqual(await f.latestState(), { state: 'BREAK', reason: 'voice_device_lost' });

  // one that never comes back is lost once the recovery time is over
  await f.register(f.me, { deviceId: desk.deviceId });
  await f.state('AVAILABLE');
  f.advance(60_000);
  const again = f.restart();
  f.advance(89_000);
  assert.deepEqual(await swept(again), []);
  f.advance(1_000);
  assert.deepEqual(await swept(again), [desk.deviceId]);
  assert.deepEqual(await f.latestState(), { state: 'BREAK', reason: 'voice_device_lost' });
});

test('only the attached device that is not a simulator gets the SIP credential; readiness needs SIP and a microphone', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const sim = await f.register(f.me, { kind: 'simulator', label: 'Sim' });
  const leaseId = await f.lease();
  await rejects(f.store.issueCredentials(f.me, desk.deviceId), 'DEVICE_NOT_ATTACHED');
  await rejects(f.store.issueCredentials(f.me, sim.deviceId), 'SIMULATOR_NO_SIP');
  await rejects(
    f.store.issueCredentials({ tenantId: f.tenantA, userId: f.mateA }, desk.deviceId),
    'DEVICE_UNKNOWN',
  );
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await f.store.issueCredentials(f.me, desk.deviceId);
  assert.deepEqual(f.issued, [leaseId]);

  const ready = () =>
    withTenantDatabaseTransaction(application, f.tenantA, (tx) =>
      voiceDeviceReady(tx, f.tenantA, desk.deviceId),
    );
  assert.equal(await ready(), false);
  assert.deepEqual(await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY }), {
    held: true,
    attachedLeaseId: leaseId,
  });
  assert.equal(await ready(), true);
  await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY, microphone: 'DENIED' });
  assert.equal(await ready(), false);
  assert.deepEqual(await f.store.seen(f.me, desk.deviceId, randomUUID()), {
    held: false,
    attachedLeaseId: null,
  });
});

test('the real credential service gives the SIP credential only to the device attached at that moment', async (t) => {
  const f = await setup(t);
  await owner.user.update({ where: { id: f.agentA }, data: { extension: '7300' } });
  const credentials = configuredAgentSipCredentialService(application, {
    SIP_BROWSER_NODES_JSON: JSON.stringify([
      {
        telephonyNodeId: 'fs-local',
        wssUrl: 'ws://localhost:5066',
        directoryPassword: 'directory-test-secret',
      },
    ]),
  });
  const store = new VoiceDeviceStore(application, { sipCredentials: credentials });
  const desk = await f.register();
  const phone = await f.register(f.me, { kind: 'mobile', label: 'Phone' });
  const leaseId = await f.lease();
  const issue = (voiceDeviceId: string | null) =>
    credentials.issue({ ...f.me, workSessionLeaseId: leaseId, voiceDeviceId });
  // no device attached: the browser may hold the audio, a device may not
  assert.equal((await issue(null)).leaseId, leaseId);
  await assert.rejects(issue(desk.deviceId), /Conflict/);
  await store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await assert.rejects(issue(null), /Conflict/);
  assert.equal((await store.issueCredentials(f.me, desk.deviceId)).leaseId, leaseId);
  // a device switched out between its check and the issue gets nothing (the check repeats under the lease lock)
  await store.attach(f.me, {
    leaseId,
    deviceId: phone.deviceId,
    expectedDeviceId: desk.deviceId,
    correlationId: 'c',
  });
  await assert.rejects(issue(desk.deviceId), /Conflict/);
  const revoked = await owner.agentSipCredential.findUniqueOrThrow({
    where: { workSessionLeaseId: leaseId },
  });
  assert.ok(revoked.revokedAt, 'the switch revoked the desk credential and nothing reissued it');
  await rejects(store.issueCredentials(f.me, desk.deviceId), 'DEVICE_NOT_ATTACHED');
});

test('the directory asks FreeSWITCH for INFO DTMF only while a dtmf-info device is attached', async (t) => {
  const f = await setup(t);
  await owner.user.update({ where: { id: f.agentA }, data: { extension: '7301' } });
  const credentials = configuredAgentSipCredentialService(application, {
    SIP_BROWSER_NODES_JSON: JSON.stringify([
      {
        telephonyNodeId: 'fs-local',
        wssUrl: 'ws://localhost:5066',
        directoryPassword: 'directory-test-secret',
      },
    ]),
  });
  const store = new VoiceDeviceStore(application, { sipCredentials: credentials });
  const desk = await f.register();
  const phone = await f.register(f.me, {
    kind: 'mobile',
    label: 'Phone',
    capabilities: ['sip', 'mute', 'dtmf-info'],
  });
  const leaseId = await f.lease();
  const lookup = () =>
    credentials.directory({
      telephonyNodeId: 'fs-local',
      extension: '7301',
      sipDomain: `${f.tenantA}.device.test`,
    });

  await store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await store.issueCredentials(f.me, desk.deviceId);
  assert.equal((await lookup())?.dtmfInfo, false);

  await store.attach(f.me, {
    leaseId,
    deviceId: phone.deviceId,
    expectedDeviceId: desk.deviceId,
    correlationId: 'c',
  });
  await store.issueCredentials(f.me, phone.deviceId);
  assert.equal((await lookup())?.dtmfInfo, true);

  // back to the desk: the next call to this Agent is created without INFO DTMF again
  await store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: phone.deviceId,
    correlationId: 'c',
  });
  await store.issueCredentials(f.me, desk.deviceId);
  assert.equal((await lookup())?.dtmfInfo, false);
});

test('#1112 Phone call commands: mute, unmute and hang up of my live Phone call only', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const leaseId = await f.lease();
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  async function phoneCall(userId: string, status: string, deviceAnswered: boolean) {
    const id = randomUUID();
    const decisionId = randomUUID();
    await f.owner.cgDecisionLog.create({
      data: {
        id: decisionId,
        tenantId: f.tenantA,
        channel: 'VOICE',
        purpose: 'PHONE_DIRECT',
        source: 'PHONE',
        sourceId: id,
        actionKey: `phone:${userId}:${id}`,
        inputHash: 'f'.repeat(64),
        decision: 'ALLOW',
        reasonCode: 'PHONE_ALLOWED',
        policyVersion: 1,
        gate: 'HARD_RESTRICTION',
        trace: [],
      },
    });
    await f.owner.phoneCall.create({
      data: {
        tenantId: f.tenantA,
        id,
        userId,
        clientRequestId: `req-${id.slice(0, 12)}`,
        decisionId,
        destination: '+66812345678',
        extension: '1001',
        deviceLegUuid: randomUUID(),
        remoteLegUuid: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        status,
        dispatchedAt: new Date(),
        ...(deviceAnswered ? { deviceAnsweredAt: new Date() } : {}),
        ...(status === 'ANSWERED' ? { answeredAt: new Date() } : {}),
      },
    });
    return id;
  }
  const command = (interactionId: string, action: 'mute' | 'unmute' | 'hangup' | 'accept') =>
    f.store.planCommand(f.me, {
      leaseId,
      interactionId,
      commandId: randomUUID(),
      correlationId: 'c',
      action,
      phoneCall: true,
    });

  const live = await phoneCall(f.agentA, 'ANSWERED', true);
  assert.deepEqual(await command(live, 'mute'), { deviceId: desk.deviceId });
  assert.deepEqual(await command(live, 'unmute'), { deviceId: desk.deviceId });
  assert.deepEqual(await command(live, 'hangup'), { deviceId: desk.deviceId });
  await rejects(command(live, 'accept'), 'VALIDATION_FAILED');
  // the number is ringing after my phone answered: still my live call
  assert.deepEqual(await command(await phoneCall(f.agentA, 'DIALING', true), 'mute'), {
    deviceId: desk.deviceId,
  });
  await rejects(
    command(await phoneCall(f.agentA, 'DIALING', false), 'mute'),
    'PHONE_CALL_NOT_ACTIVE',
  );
  await rejects(
    command(await phoneCall(f.mateA, 'ANSWERED', true), 'mute'),
    'PHONE_CALL_NOT_FOUND',
  );
  // an interaction id is not a Phone call, and the audit event names no interaction
  await rejects(command(randomUUID(), 'mute'), 'PHONE_CALL_NOT_FOUND');
  const events = await f.owner.agentVoiceDeviceEvent.findMany({
    where: { tenantId: f.tenantA, action: 'COMMAND_SENT' },
    select: { interactionId: true },
  });
  assert.ok(events.length >= 4);
  assert.ok(events.every((event) => event.interactionId === null));
});

test('#1112 Phone call microphone without a work session: the D-Phone in a call takes it', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const phone = await f.register(f.me, { kind: 'mobile', label: 'Phone' });
  const mate = { tenantId: f.tenantA, userId: f.mateA };
  const mates = await f.register(mate, { label: 'Mate PC' });
  async function phoneCall(userId: string) {
    const id = randomUUID();
    const decisionId = randomUUID();
    await f.owner.cgDecisionLog.create({
      data: {
        id: decisionId,
        tenantId: f.tenantA,
        channel: 'VOICE',
        purpose: 'PHONE_DIRECT',
        source: 'PHONE',
        sourceId: id,
        actionKey: `phone:${userId}:${id}`,
        inputHash: 'f'.repeat(64),
        decision: 'ALLOW',
        reasonCode: 'PHONE_ALLOWED',
        policyVersion: 1,
        gate: 'HARD_RESTRICTION',
        trace: [],
      },
    });
    await f.owner.phoneCall.create({
      data: {
        tenantId: f.tenantA,
        id,
        userId,
        clientRequestId: `req-${id.slice(0, 12)}`,
        decisionId,
        destination: '+66812345678',
        extension: '1001',
        deviceLegUuid: randomUUID(),
        remoteLegUuid: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        status: 'ANSWERED',
        dispatchedAt: new Date(),
        deviceAnsweredAt: new Date(),
        answeredAt: new Date(),
      },
    });
    return id;
  }
  const command = (interactionId: string, action: 'mute' | 'unmute' | 'hangup') =>
    f.store.planCommand(f.me, {
      leaseId: null,
      interactionId,
      commandId: randomUUID(),
      correlationId: 'c',
      action,
      phoneCall: true,
    });
  const live = await phoneCall(f.agentA);

  // a tenant without Phone: nothing, as on the other Phone routes
  assert.equal(await f.owner.tenantPlanBinding.count({ where: { tenantId: f.tenantA } }), 0);
  await rejects(f.store.phoneCallDevice(f.me, live), 'PHONE_NOT_ENABLED');
  await rejects(command(live, 'mute'), 'PHONE_NOT_ENABLED');
  await f.owner.tenantPlanBinding.create({
    data: {
      tenantId: f.tenantA,
      planCode: 'growth',
      planVersion: 1,
      snapshotDigest: '0'.repeat(64),
      entitlements: { module_phone: true },
      provisioningRequestId: randomUUID(),
    },
  });

  // no D-Phone reports a call yet
  assert.equal(await f.store.phoneCallDevice(f.me, live), null);
  await rejects(command(live, 'mute'), 'DEVICE_NOT_IN_CALL');

  await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY });
  await f.store.seen(f.me, phone.deviceId, phone.connectionId, {
    ...READY,
    call: 'ACTIVE',
    muted: true,
  });
  // another user's device in a call is never mine
  await f.store.seen(mate, mates.deviceId, mates.connectionId, { ...READY, call: 'ACTIVE' });
  assert.deepEqual(await f.store.phoneCallDevice(f.me, live), {
    deviceId: phone.deviceId,
    muted: true,
  });
  assert.deepEqual(await command(live, 'unmute'), { deviceId: phone.deviceId });
  // hanging up goes through Phone itself; without a lease a customer interaction takes nothing
  await rejects(command(live, 'hangup'), 'VALIDATION_FAILED');
  await rejects(
    f.store.planCommand(f.me, {
      leaseId: null,
      interactionId: randomUUID(),
      commandId: randomUUID(),
      correlationId: 'c',
      action: 'mute',
    }),
    'VALIDATION_FAILED',
  );
  await rejects(f.store.phoneCallDevice(f.me, await phoneCall(f.mateA)), 'PHONE_CALL_NOT_FOUND');

  // two of my devices in a call: the call is not guessed
  await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY, call: 'ACTIVE' });
  assert.equal(await f.store.phoneCallDevice(f.me, live), null);
  await rejects(command(live, 'mute'), 'DEVICE_NOT_IN_CALL');
  // a customer call on the D-Phone attached to my work session (a forced state) is not the Phone call
  const leaseId = await f.lease();
  await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY });
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  await f.interaction('ACTIVE');
  await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY, call: 'ACTIVE' });
  assert.deepEqual(await f.store.phoneCallDevice(f.me, live), {
    deviceId: phone.deviceId,
    muted: true,
  });
  await f.store.seen(f.me, desk.deviceId, desk.connectionId, { ...READY });
  // a call that is over has no device
  const over = await phoneCall(f.agentA);
  await f.owner.phoneCall.update({
    where: { tenantId_id: { tenantId: f.tenantA, id: over } },
    data: { status: 'ENDED', endedAt: new Date() },
  });
  assert.equal(await f.store.phoneCallDevice(f.me, over), null);
  await rejects(command(over, 'mute'), 'PHONE_CALL_NOT_ACTIVE');

  // the device went offline: nothing in the call any more
  await f.store.disconnected(f.me, phone.deviceId, phone.connectionId, 'c');
  assert.equal(await f.store.phoneCallDevice(f.me, live), null);
  const events = await f.owner.agentVoiceDeviceEvent.findMany({
    where: { tenantId: f.tenantA, action: 'COMMAND_SENT', deviceId: phone.deviceId },
    select: { leaseId: true, interactionId: true },
  });
  assert.deepEqual(events, [{ leaseId: null, interactionId: null }]);
});

test('#1359 a click-to-call can be hung up and muted while the customer is still ringing', async (t) => {
  const f = await setup(t);
  const desk = await f.register();
  const leaseId = await f.lease();
  await f.store.attach(f.me, {
    leaseId,
    deviceId: desk.deviceId,
    expectedDeviceId: null,
    correlationId: 'c',
  });
  const interactionId = await f.interaction('ASSIGNED');
  await f.owner.interaction.update({
    where: { id: interactionId },
    data: { direction: 'OUTBOUND', metadata: { source: 'DPHONE_CLICK_TO_CALL' } },
  });
  for (const action of ['mute', 'hangup'] as const)
    assert.deepEqual(
      await f.store.planCommand(f.me, {
        leaseId,
        interactionId,
        commandId: randomUUID(),
        correlationId: 'c',
        action,
      }),
      { deviceId: desk.deviceId },
    );
});
