import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { configuredAgentSipCredentialService } from './agent-sip-credentials.js';
import {
  ManagedVoiceRuntime,
  type ManagedVoiceDirectCommand,
  type ManagedVoiceEvent,
  type ManagedVoiceHeldCustomer,
} from '@d-contact/router';
import type { VerifiedOidcClaims } from '@d-contact/workspace-session';
import {
  AGENT_WORKSPACE_CALL_TRANSFER,
  AGENT_WORKSPACE_DATABASE,
  AgentWorkspaceController,
} from './agent-workspace-api.js';
import { AGENT_SIP_CREDENTIALS } from './agent-sip-credentials.js';
import { CALL_TRANSFERS_DATABASE, CallTransfersController } from './call-transfers-api.js';
import { SupervisorLiveController, SupervisorLiveEventStream } from './supervisor-live-api.js';
import { readAgentHistory } from './agent-history.js';
import { readAgentWrapup } from './agent-wrapup-v1.js';
import { readTeamHistory, readTeamHistoryItem, readTeamHistorySummary } from './team-history.js';
import { readTransferMarks } from './transfer-marks.js';
import { eraseExpiredTransferNotes } from './transfer-notes.js';
import { VoiceDeviceStore } from './voice-device-store.js';
import { WorkSessionLeases } from './work-session.js';
import {
  GATEWAY_DIAGNOSTICS,
  OIDC_ACCESS_TOKEN_VERIFIER,
  OidcGlobalGuard,
  TENANT_LIFECYCLE,
} from './gateway-auth.js';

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
after(() => Promise.all([owner.$disconnect(), application.$disconnect()]));

/** one managed queue of its own team with its Agents, each with the skill of the queue */
async function addQueue(
  tenantId: string,
  name: string,
  destination: string,
  states: ('AVAILABLE' | 'BREAK' | 'OFFLINE')[],
) {
  const [teamId, queueId, skillId, destinationId] = Array.from({ length: 4 }, () => randomUUID());
  await owner.team.create({ data: { id: teamId!, tenantId, name } });
  await owner.queue.create({
    data: {
      id: queueId!,
      tenantId,
      teamId,
      name,
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
    },
  });
  await owner.skill.create({
    data: { id: skillId!, tenantId, teamId, code: name.toUpperCase(), name, voiceConfigVersion: 1 },
  });
  await owner.queueSkill.create({
    data: { tenantId, queueId: queueId!, skillId: skillId!, minLevel: 1 },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${queueId}::uuid)`;
  await owner.voiceDestination.create({
    data: { id: destinationId!, tenantId, queueId: queueId!, destination },
  });
  const agentIds: string[] = [];
  for (const [index, state] of states.entries()) {
    const id = randomUUID();
    agentIds.push(id);
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role: 'AGENT',
        displayName: `${name} agent ${index + 1}`,
        email: `${id}@test.invalid`,
        passwordHash: 'unused',
        extension: `${destination.slice(0, 3)}${index}`,
      },
    });
    await owner.agentSkill.create({
      data: { tenantId, userId: id, skillId: skillId!, level: 1 },
    });
    await owner.agentStateLog.create({ data: { tenantId, userId: id, state } });
  }
  return { queueId: queueId!, destinationId: destinationId!, agentIds };
}

async function fixture(t: { after(work: () => Promise<unknown>): void }) {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Transfer API test',
      slug: `transfer-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  const service = await addQueue(tenantId, 'Service', '2000', ['AVAILABLE']);
  const billing = await addQueue(tenantId, 'Billing', '2010', ['AVAILABLE']);
  const claims = await addQueue(tenantId, 'Claims', '2020', ['OFFLINE']);
  const support = await addQueue(tenantId, 'Support', '2030', ['BREAK']);
  await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason,destination_pool)
    VALUES(${tenantId}::uuid,1,'UAT_EXPLICIT',10,10,10,10,'test',clock_timestamp(),'test','test',${JSON.stringify([{ destinationId: service.destinationId, telephonyNodeId: 'fs-test' }])}::jsonb)`;

  const commands: ManagedVoiceDirectCommand[] = [];
  const line: { customer: ManagedVoiceHeldCustomer } = { customer: 'HELD' };
  const runtime = new ManagedVoiceRuntime(
    application,
    {
      readback: async () => ({ callerExists: true, blegExists: true }),
      execute: async (command) => {
        commands.push(command);
        return command.type === 'transfer.hold'
          ? { confirmed: true, customer: line.customer }
          : command.type === 'transfer.bridge'
            ? { confirmed: true, customer: 'WITH_AGENT' }
            : { confirmed: true };
      },
    },
    application,
  );
  const event: ManagedVoiceEvent = {
    tenantId,
    telephonyNodeId: 'fs-test',
    callUuid: randomUUID(),
    type: 'call.created',
    destination: '2000',
    caller: '0810000001',
  };
  const flush = () => runtime.flushCommands(tenantId, 'fs-test');
  /** the Agent who was offered the call last answers */
  const answer = async () => {
    const offer = commands.filter((command) => command.type === 'offer.create').at(-1)!;
    await runtime.handle({
      ...event,
      type: 'call.answered',
      agentId: offer.agentId,
      offerId: offer.offerId!,
      blegUuid: offer.blegUuid,
    });
    await flush();
  };
  /** the Agent who was offered the call last puts the phone down */
  const hangUp = async () => {
    const offer = commands.filter((command) => command.type === 'offer.create').at(-1)!;
    await runtime.handle({
      ...event,
      type: 'call.hangup',
      agentId: offer.agentId,
      offerId: offer.offerId!,
      blegUuid: offer.blegUuid,
      hangupInitiator: 'agent',
    });
    await flush();
  };
  /** what happens to the phone of the second Agent of a consult */
  const colleague = async (type: 'call.answered' | 'call.hangup') => {
    const ring = commands.filter((command) => command.type === 'consult.create').at(-1)!;
    await runtime.handle({
      ...event,
      type,
      agentId: ring.agentId,
      offerId: ring.offerId!,
      blegUuid: ring.blegUuid,
    });
    await flush();
  };
  const interactionId = (await runtime.handle(event))!.interactionId;
  await flush();
  await answer();

  const verifier = {
    verifyAccessToken: async (token: string): Promise<VerifiedOidcClaims> => {
      const [tenant, userId, role] = token.split('|');
      const slug = `transfer-${tenant}`;
      return {
        tenant_id: tenant!,
        tenant_slug: slug,
        organization: { [slug]: { tenant_id: [tenant!] } },
        dc_user_id: userId!,
        sid: `session-${userId}`,
        exp: 2_000_000_000,
        realm_access: { roles: [role!] },
      };
    },
  };
  @Module({
    controllers: [AgentWorkspaceController, CallTransfersController],
    providers: [
      { provide: AGENT_WORKSPACE_DATABASE, useValue: application },
      { provide: CALL_TRANSFERS_DATABASE, useValue: application },
      { provide: AGENT_WORKSPACE_CALL_TRANSFER, useValue: true },
      { provide: AGENT_SIP_CREDENTIALS, useValue: {} },
      { provide: OIDC_ACCESS_TOKEN_VERIFIER, useValue: verifier },
      { provide: TENANT_LIFECYCLE, useValue: { isActive: async () => true } },
      {
        provide: GATEWAY_DIAGNOSTICS,
        useValue: { write: () => undefined },
      },
      { provide: APP_GUARD, useClass: OidcGlobalGuard },
    ],
  })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: ['error'] });
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1/workspace/agent`;
  const as = (userId: string, role = 'agent') => {
    const call = async (path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${tenantId}|${userId}|${role}`,
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests compare what came back
      return { status: response.status, body: (await response.json()) as any };
    };
    return {
      targets: (id = interactionId) => call(`/interactions/${id}/transfer-targets`),
      transfer: (values: Record<string, unknown> = {}, id = interactionId) =>
        call(`/interactions/${id}/transfers`, {
          transferId: randomUUID(),
          targetQueueId: billing.queueId,
          ...values,
        }),
      colleagues: (search = '', id = interactionId) =>
        call(`/interactions/${id}/consult-targets?search=${encodeURIComponent(search)}`),
      act: (transferId: string, action: string) => call(`/transfers/${transferId}/${action}`, {}),
      snapshot: async () => (await call('/snapshot')).body,
    };
  };
  return {
    tenantId,
    service,
    billing,
    claims,
    support,
    interactionId,
    line,
    flush,
    answer,
    hangUp,
    colleague,
    as,
    first: as(service.agentIds[0]!),
    second: as(billing.agentIds[0]!),
  };
}

test('an Agent sends the call to another queue; the next Agent sees who sent it and the note', async (t) => {
  const f = await fixture(t);
  const before = await f.first.snapshot();
  assert.equal(before.capabilities.callTransferV1, 1);
  assert.deepEqual(
    [
      before.interaction.transferable,
      before.interaction.transfer,
      before.interaction.transferredFrom,
    ],
    [true, undefined, undefined],
  );
  assert.deepEqual(await f.first.targets(), {
    status: 200,
    body: {
      queues: [
        { id: f.billing.queueId, name: 'Billing', state: 'FREE' },
        { id: f.claims.queueId, name: 'Claims', state: 'UNSTAFFED' },
        { id: f.support.queueId, name: 'Support', state: 'BUSY' },
      ],
    },
  });
  const transferId = randomUUID();
  const asked = { transferId, note: '  charged twice  ' };
  assert.deepEqual(await f.first.transfer(asked), { status: 202, body: { status: 'REQUESTED' } });
  assert.deepEqual(await f.first.transfer(asked), { status: 202, body: { status: 'REQUESTED' } });
  assert.deepEqual(await f.first.transfer(), {
    status: 409,
    body: { code: 'TRANSFER_OPEN' },
  });
  assert.deepEqual((await f.first.snapshot()).interaction.transfer, {
    id: transferId,
    kind: 'QUEUE',
    status: 'REQUESTED',
    reason: null,
    queueName: 'Billing',
    agentName: null,
    customerHeldAt: null,
  });

  await f.flush();
  const sent = (await f.first.snapshot()).interaction;
  assert.deepEqual([sent.state, sent.transfer.status], ['WRAPUP', 'COMPLETED']);
  assert.equal(JSON.stringify(sent).includes('charged'), false, 'the writer knows what it said');

  const ringing = (await f.second.snapshot()).interaction;
  assert.equal(ringing.state, 'ASSIGNED');
  assert.deepEqual(ringing.transferredFrom, {
    agentName: 'Service agent 1',
    queueName: 'Service',
    note: null,
  });
  await f.answer();
  const taken = (await f.second.snapshot()).interaction;
  assert.deepEqual(
    [taken.state, taken.caller, taken.transferable, taken.transferredFrom.note],
    ['ACTIVE', '0810000001', true, 'charged twice'],
  );
  // the first Agent no longer holds the call
  assert.deepEqual((await f.first.transfer()).body, { code: 'TRANSFER_NOT_ACTIVE' });
  assert.deepEqual((await f.first.targets(taken.id)).body, { code: 'TRANSFER_NOT_ACTIVE' });
});

test('a queue that takes no call and a customer who could not be held leave the Agent with the call', async (t) => {
  const f = await fixture(t);
  const refused = await f.first.transfer({ targetQueueId: f.claims.queueId, note: 'private' });
  assert.deepEqual(refused, {
    status: 202,
    body: { status: 'FAILED', reason: 'TARGET_NOT_READY' },
  });
  f.line.customer = 'WITH_AGENT';
  assert.equal((await f.first.transfer({ note: 'private' })).body.status, 'REQUESTED');
  await f.flush();
  const { state, transfer } = (await f.first.snapshot()).interaction;
  assert.deepEqual([state, transfer.status, transfer.reason], ['ACTIVE', 'FAILED', 'HOLD_FAILED']);
  // nobody will get these notes
  assert.equal(
    await owner.voiceTransfer.count({ where: { tenantId: f.tenantId, note: { not: null } } }),
    0,
  );
});

test('the list says which queues are closed or not set up, and a closed one is refused', async (t) => {
  const f = await fixture(t);
  const hours = await owner.businessHours.create({
    data: {
      id: randomUUID(),
      tenantId: f.tenantId,
      name: 'Never open',
      timezone: 'Asia/Bangkok',
      weekly: [],
      status: 'ACTIVE',
    },
  });
  await owner.$executeRaw`UPDATE voice_managed_queue_policies SET business_hours_id=${hours.id}::uuid
    WHERE tenant_id=${f.tenantId}::uuid AND queue_id=${f.billing.queueId}::uuid`;
  await owner.queueSkill.deleteMany({
    where: { tenantId: f.tenantId, queueId: f.support.queueId },
  });
  const { body } = await f.first.targets();
  assert.deepEqual(
    body.queues.map((queue: { name: string; state: string }) => [queue.name, queue.state]),
    [
      ['Billing', 'CLOSED'],
      ['Claims', 'UNSTAFFED'],
      ['Support', 'OFF'],
    ],
  );
  assert.equal((await f.first.transfer()).body.reason, 'TARGET_NOT_READY');
});

test('a queue that keeps its calls says so, and refuses what is asked anyway', async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.first.snapshot()).interaction.transferKinds, ['QUEUE', 'CONSULT']);
  const set = (data: object) =>
    owner.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET LOCAL session_replication_role = replica`;
      await transaction.voiceManagedQueuePolicy.update({
        where: { tenantId_queueId: { tenantId: f.tenantId, queueId: f.service.queueId } },
        data,
      });
    });
  await set({ transferQueues: 'NONE' });
  const { transferable, transferKinds } = (await f.first.snapshot()).interaction;
  assert.deepEqual([transferable, transferKinds], [true, ['CONSULT']]);
  assert.deepEqual((await f.first.targets()).body, { queues: [] });
  const refused = await f.first.transfer();
  assert.deepEqual([refused.status, refused.body.code], [409, 'TRANSFER_TARGET_UNKNOWN']);
  await set({ transferAgents: 'NONE' });
  assert.deepEqual((await f.first.snapshot()).interaction.transferKinds, []);
});

test('an Agent of another tenant cannot tell that the call exists', async (t) => {
  const f = await fixture(t);
  const other = await fixture(t);
  assert.deepEqual((await other.first.targets(f.interactionId)).body, {
    code: 'TRANSFER_NOT_ACTIVE',
  });
  const body = { targetQueueId: other.billing.queueId };
  assert.deepEqual((await other.first.transfer(body, f.interactionId)).body, {
    code: 'TRANSFER_NOT_ACTIVE',
  });
  // nor send a call to a queue of that tenant
  assert.deepEqual((await f.first.transfer(body)).body, { code: 'TRANSFER_TARGET_UNKNOWN' });
});

test('only the Agent of the call can transfer it, and the request is checked before anything is stored', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.second.targets()).status, 409);
  assert.deepEqual((await f.second.transfer()).body, { code: 'TRANSFER_NOT_ACTIVE' });
  assert.equal((await f.as(f.service.agentIds[0]!, 'supervisor').transfer()).status, 403);
  for (const [values, field] of [
    [{ transferId: 'x' }, 'transferId'],
    [{ targetQueueId: undefined }, 'targetQueueId'],
    [{ note: 'x'.repeat(1001) }, 'note'],
    [{ note: 'a\0b' }, 'note'],
    [{ note: 5 }, 'note'],
  ] as const) {
    const answer = await f.first.transfer(values);
    assert.deepEqual([answer.status, answer.body.field], [400, field]);
  }
  const unknown = { targetQueueId: randomUUID() };
  assert.deepEqual((await f.first.transfer(unknown)).body, { code: 'TRANSFER_TARGET_UNKNOWN' });
  assert.deepEqual((await f.first.transfer({ targetQueueId: f.service.queueId })).body, {
    code: 'TRANSFER_TARGET_UNKNOWN',
  });
  assert.equal(await owner.voiceTransfer.count({ where: { tenantId: f.tenantId } }), 0);
  // a character outside the basic plane counts as one, as in the database
  assert.equal((await f.first.transfer({ note: '😀'.repeat(1000) })).status, 202);
});

test('an Agent asks a colleague first, and the colleague gets the call with the note', async (t) => {
  const f = await fixture(t);
  const [target] = f.billing.agentIds;
  assert.deepEqual(await f.first.colleagues(), {
    status: 200,
    body: {
      agents: [
        { id: target, name: 'Billing agent 1', teamName: 'Billing', state: 'FREE' },
        { id: f.support.agentIds[0], name: 'Support agent 1', teamName: 'Support', state: 'AWAY' },
        { id: f.claims.agentIds[0], name: 'Claims agent 1', teamName: 'Claims', state: 'OFFLINE' },
      ],
    },
  });
  assert.equal((await f.first.colleagues('claims')).body.agents.length, 1);
  assert.deepEqual((await f.second.colleagues()).body, { code: 'TRANSFER_NOT_ACTIVE' });

  const transferId = randomUUID();
  const asked = {
    transferId,
    targetQueueId: undefined,
    targetAgentId: target,
    note: 'charged twice',
  };
  assert.deepEqual(await f.first.transfer(asked), { status: 202, body: { status: 'REQUESTED' } });
  assert.equal((await f.second.snapshot()).consult, undefined, 'nothing rings yet');
  await f.flush();
  const asking = (await f.first.snapshot()).interaction;
  assert.ok(Date.parse(asking.transfer.customerHeldAt));
  assert.deepEqual(
    [asking.state, { ...asking.transfer, customerHeldAt: '' }],
    [
      'ACTIVE',
      {
        id: transferId,
        kind: 'CONSULT',
        status: 'RINGING',
        reason: null,
        queueName: null,
        agentName: 'Billing agent 1',
        customerHeldAt: '',
      },
    ],
  );
  const ringing = await f.second.snapshot();
  assert.equal(ringing.interaction, null);
  const consult = {
    id: transferId,
    status: 'RINGING',
    agentName: 'Service agent 1',
    queueName: 'Service',
    note: null,
  };
  assert.deepEqual(ringing.consult, consult);
  await f.colleague('call.answered');
  const { consult: talking, agent } = await f.second.snapshot();
  assert.deepEqual(talking, { ...consult, status: 'TALKING', note: 'charged twice' });
  assert.equal(agent.state, 'BUSY');

  // only the two of them, each in their own part
  assert.deepEqual((await f.second.act(transferId, 'complete')).body, {
    code: 'TRANSFER_TARGET_UNKNOWN',
  });
  assert.deepEqual((await f.first.act(transferId, 'leave')).body, {
    code: 'TRANSFER_TARGET_UNKNOWN',
  });
  const other = await fixture(t);
  assert.equal((await other.first.act(transferId, 'complete')).status, 409);
  assert.equal((await f.first.act(transferId, 'toString')).status, 404);
  assert.deepEqual(await f.first.act(transferId, 'complete'), {
    status: 202,
    body: { status: 'COMPLETING' },
  });
  await f.flush();
  const sent = (await f.first.snapshot()).interaction;
  assert.deepEqual([sent.state, sent.transfer.status], ['WRAPUP', 'COMPLETED']);
  const taken = await f.second.snapshot();
  assert.equal(taken.consult, undefined);
  assert.deepEqual(
    [taken.interaction.state, taken.interaction.caller, taken.interaction.transferredFrom],
    [
      'ACTIVE',
      '0810000001',
      { agentName: 'Service agent 1', queueName: 'Service', note: 'charged twice' },
    ],
  );
});

test('either Agent ends a consult, and the first one has the customer again', async (t) => {
  const f = await fixture(t);
  const body = { targetQueueId: undefined, targetAgentId: f.billing.agentIds[0] };
  const ask = async () => {
    const transferId = randomUUID();
    assert.equal((await f.first.transfer({ ...body, transferId })).body.status, 'REQUESTED');
    await f.flush();
    await f.colleague('call.answered');
    return transferId;
  };
  const back = async (reason: string) => {
    assert.equal((await f.first.snapshot()).interaction.transfer.status, 'RETURNING');
    assert.equal((await f.second.snapshot()).consult, undefined);
    await f.flush();
    const { state, transfer } = (await f.first.snapshot()).interaction;
    assert.deepEqual([state, transfer.status, transfer.reason], ['ACTIVE', 'RETURNED', reason]);
    assert.equal((await f.second.snapshot()).agent.state, 'AVAILABLE');
  };
  await f.first.act(await ask(), 'return');
  await back('AGENT_CANCELLED');
  await f.second.act(await ask(), 'leave');
  await back('CONSULT_HANGUP');
  const refused = { targetQueueId: undefined, targetAgentId: f.support.agentIds[0] };
  assert.deepEqual((await f.first.transfer(refused)).body, {
    status: 'FAILED',
    reason: 'TARGET_NOT_READY',
  });
  for (const [values, field] of [
    [{ targetAgentId: 'x', targetQueueId: undefined }, 'targetAgentId'],
    [{ targetAgentId: f.support.agentIds[0] }, 'targetQueueId'],
  ] as const)
    assert.equal((await f.first.transfer(values)).body.field, field);
  assert.equal((await f.first.colleagues('x'.repeat(101))).status, 400);
});

test('an Agent asked by a colleague has work in hand for everything that would take it away', async (t) => {
  const f = await fixture(t);
  const [userId] = f.billing.agentIds as [string];
  const me = { tenantId: f.tenantId, userId };
  // the sweep of lost devices looks at every tenant, so nothing may stay behind for other suites
  t.after(async () => {
    const where = { tenantId: f.tenantId };
    await owner.agentVoiceDeviceEvent.deleteMany({ where });
    await owner.agentSipCredential.deleteMany({ where });
    await owner.agentWorkSessionLease.deleteMany({ where });
    await owner.agentVoiceDevice.deleteMany({ where });
  });
  const transferId = randomUUID();
  const devices = new VoiceDeviceStore(application, {
    sipCredentials: {} as never,
    sipRegistrations: { flush: () => undefined },
  });
  const { deviceId } = await devices.register(me, {
    kind: 'desktop',
    label: 'Desk',
    appVersion: '1.0.0',
    capabilities: ['sip'],
    connectionId: randomUUID(),
    correlationId: 'c',
  });
  const sessions = new WorkSessionLeases(application);
  const lease = async () => {
    const id = randomUUID();
    const now = new Date();
    await owner.agentWorkSessionLease.create({
      data: {
        id,
        ...me,
        surface: 'workspace',
        acquiredAt: now,
        heartbeatAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        voiceDeviceId: deviceId,
      },
    });
    return id;
  };
  const leaseId = await lease();
  const command = (action: 'accept' | 'hangup') =>
    devices.planCommand(me, {
      leaseId,
      commandId: randomUUID(),
      action,
      interactionId: transferId,
      correlationId: 'c',
    });
  const code = (expected: string) => (error: { code?: string }) => error.code === expected;
  await f.first.transfer({ transferId, targetQueueId: undefined, targetAgentId: userId });
  await assert.rejects(command('accept'), code('INTERACTION_NOT_RINGING'));
  await f.flush();
  await assert.rejects(command('hangup'), code('INTERACTION_NOT_ACTIVE'));
  assert.deepEqual(await command('accept'), { deviceId });
  await f.colleague('call.answered');
  assert.deepEqual(await command('hangup'), { deviceId });
  // the page was closed while they talk on the device: it can still register
  const credentials = configuredAgentSipCredentialService(application, {
    SIP_BROWSER_NODES_JSON: JSON.stringify([
      {
        telephonyNodeId: 'fs-local',
        wssUrl: 'ws://localhost:5066',
        directoryPassword: 'x'.repeat(16),
      },
    ]),
  });
  const credential = () => credentials.issue({ ...me, workSessionLeaseId: leaseId });
  const directory = async () =>
    credentials.directory({
      telephonyNodeId: 'fs-local',
      extension: (await credential()).authorizationUsername,
      sipDomain: `${f.tenantId}.test`,
    });
  await owner.agentWorkSessionLease.update({
    where: { id: leaseId },
    data: { acquiredAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1_000) },
  });
  assert.ok(await directory());
  await owner.agentWorkSessionLease.update({
    where: { id: leaseId },
    data: { expiresAt: new Date(Date.now() + 3_600_000) },
  });
  await assert.rejects(devices.revoke(me, deviceId, 'c'), code('VOICE_DEVICE_BUSY'));
  await assert.rejects(sessions.release(me, leaseId, 'c'), code('WORK_SESSION_BUSY'));
  const supervisor = new SupervisorLiveController(application, new SupervisorLiveEventStream());
  const admin = { gatewayIdentity: { ...me, userId: randomUUID(), roles: ['admin'] } };
  const force = () =>
    supervisor.forceAgentState(admin as never, userId, {
      state: 'AVAILABLE',
      reason: 'test',
      commandId: randomUUID(),
    });
  await assert.rejects(force(), /force-safe/);
  await f.second.act(transferId, 'leave');
  await f.flush();
  await assert.rejects(command('hangup'), code('INTERACTION_NOT_FOUND'));
});

/** the answer an Agent gives at the end of a piece of work, as if it was given then */
async function wrapUp(tenantId: string, interactionId: string, agentId: string) {
  await owner.$transaction([
    owner.$executeRaw`SET LOCAL session_replication_role = replica`,
    owner.$executeRaw`UPDATE interactions SET state='COMPLETED',ended_at=now() AT TIME ZONE 'UTC',
      wrap_up_code='CUSTOMER_ASSISTED' WHERE tenant_id=${tenantId}::uuid AND id=${interactionId}::uuid`,
    owner.$executeRaw`INSERT INTO interaction_wrapup_results(interaction_id,tenant_id,owner_agent_id,disposition,note,recorded_at,command_id)
      VALUES(${interactionId}::uuid,${tenantId}::uuid,${agentId}::uuid,'CUSTOMER_ASSISTED','done',clock_timestamp(),${randomUUID()}::uuid)`,
  ]);
}

test('T7 each team sees its part of a transferred call, and the call counts as one contact', async (t) => {
  const f = await fixture(t);
  const { tenantId } = f;
  const [first, second] = [f.service.agentIds[0]!, f.billing.agentIds[0]!];
  await f.first.transfer({ note: 'charged twice' });
  await f.flush();
  await f.answer();
  const taken = (await f.second.snapshot()).interaction.id as string;
  await wrapUp(tenantId, f.interactionId, first);
  await wrapUp(tenantId, taken, second);
  const person = async (role: 'ADMIN' | 'SUPERVISOR', teamId: string | null) => {
    const userId = randomUUID();
    await owner.user.create({
      data: {
        id: userId,
        tenantId,
        teamId,
        role,
        displayName: role,
        email: `${userId}@test.invalid`,
        passwordHash: 'unused',
      },
    });
    return { tenantId, userId };
  };
  const teamOf = async (id: string) =>
    (await owner.user.findUniqueOrThrow({ where: { id } })).teamId!;
  const admin = await person('ADMIN', null);
  const service = await person('SUPERVISOR', await teamOf(first));
  const out = { kind: 'QUEUE', agentName: null, queueName: 'Billing' };
  const from = { kind: 'QUEUE', agentName: 'Service agent 1', queueName: 'Service' };

  const all = await readTeamHistory(application, admin, {});
  assert.deepEqual(
    all.items.map((item) => [item.interactionId, item.transferredFrom, item.transferredTo]),
    [
      [taken, from, null],
      [f.interactionId, null, out],
    ],
  );
  const summary = await readTeamHistorySummary(application, admin, {});
  assert.deepEqual([summary.completed, summary.contacts], [2, 1]);

  const own = await readTeamHistory(application, service, {});
  assert.deepEqual(
    own.items.map((item) => item.interactionId),
    [f.interactionId],
  );
  const ownSummary = await readTeamHistorySummary(application, service, {});
  assert.deepEqual([ownSummary.completed, ownSummary.contacts], [1, 1]);
  const billing = await person('SUPERVISOR', await teamOf(second));
  const voice = await readTeamHistorySummary(application, billing, { channel: 'VOICE' });
  assert.deepEqual([voice.completed, voice.contacts], [1, 1]);
  const chat = await readTeamHistorySummary(application, billing, { channel: 'WEBCHAT' });
  assert.deepEqual([chat.completed, chat.contacts], [0, 0]);
  const detail = await readTeamHistoryItem(application, service, f.interactionId);
  assert.deepEqual([detail.transferredFrom, detail.transferredTo], [null, out]);
  assert.equal(JSON.stringify([all, own, detail]).includes('charged'), false);

  const mine = await readAgentHistory(application, { tenantId, userId: second }, {});
  assert.deepEqual([mine.items[0]!.transferredFrom, mine.items[0]!.transferredTo], [from, null]);
  const result = await readAgentWrapup(application, { tenantId, userId: second }, taken);
  assert.deepEqual({ ...result, transferredFrom: from, transferredTo: null }, result);

  // the note is erased after its time and the transfer stays
  const note = async () =>
    (await owner.voiceTransfer.findFirstOrThrow({ where: { tenantId } })).note;
  await eraseExpiredTransferNotes(application, tenantId);
  assert.equal(await note(), 'charged twice');
  await owner.$transaction([
    owner.$executeRaw`SET LOCAL session_replication_role = replica`,
    owner.$executeRaw`UPDATE voice_transfers SET ended_at=ended_at-interval '181 days' WHERE tenant_id=${tenantId}::uuid`,
  ]);
  await eraseExpiredTransferNotes(application, (await fixture(t)).tenantId);
  assert.equal(await note(), 'charged twice', 'another tenant');
  assert.equal(await eraseExpiredTransferNotes(application, tenantId), 1);
  assert.equal(await note(), null);
  assert.deepEqual((await readTeamHistory(application, admin, {})).items[0]!.transferredFrom, from);
});

test('T7 a Supervisor sees the customers a transfer keeps waiting', async (t) => {
  const f = await fixture(t);
  const live = new SupervisorLiveController(application, new SupervisorLiveEventStream());
  const teamOf = async (id: string) =>
    (await owner.user.findUniqueOrThrow({ where: { id } })).teamId!;
  const held = async (agentId?: string) => {
    const userId = randomUUID();
    if (agentId)
      await owner.user.create({
        data: {
          id: userId,
          tenantId: f.tenantId,
          teamId: await teamOf(agentId),
          role: 'SUPERVISOR',
          displayName: 'Supervisor',
          email: `${userId}@test.invalid`,
          passwordHash: 'unused',
        },
      });
    const snapshot = await live.snapshot({
      gatewayIdentity: {
        tenantId: f.tenantId,
        userId,
        roles: [agentId ? 'supervisor' : 'admin'],
      },
    } as never);
    assert.equal(snapshot.heldTotal ?? 0, (snapshot.held ?? []).length);
    return (snapshot.held ?? []).map(({ id, heldSeconds, ...row }) => {
      assert.ok(id && heldSeconds >= 0 && heldSeconds < 60);
      return row;
    });
  };
  assert.deepEqual(await held(), []);
  const transferId = randomUUID();
  const target = f.billing.agentIds[0]!;
  await f.first.transfer({ transferId, targetQueueId: undefined, targetAgentId: target });
  assert.deepEqual(await held(), [], 'the Agent still has the customer');
  await f.flush();
  const consulting = {
    stage: 'RINGING',
    agentName: 'Service agent 1',
    colleagueName: 'Billing agent 1',
    queueName: 'Service',
  };
  assert.deepEqual(await held(), [consulting]);
  assert.deepEqual(await held(f.service.agentIds[0]), [consulting]);
  assert.deepEqual(await held(target), [consulting], 'the team of the colleague');
  assert.deepEqual(await held(f.claims.agentIds[0]), []);
  await f.colleague('call.answered');
  assert.deepEqual(await held(), [{ ...consulting, stage: 'TALKING' }]);
  await f.first.act(transferId, 'return');
  assert.deepEqual(await held(), [{ ...consulting, stage: 'RETURNING' }]);
  await f.flush();
  assert.deepEqual(await held(), [], 'back with the first Agent');

  await f.first.transfer();
  await f.flush();
  const waiting = {
    stage: 'QUEUE',
    agentName: 'Service agent 1',
    colleagueName: null,
    queueName: 'Billing',
  };
  assert.deepEqual(await held(target), [waiting]);
  await f.answer();
  assert.deepEqual(await held(), []);
});

test('T7 a customer whose Agent is cut off before the transfer waits again, which is not a transfer', async (t) => {
  const f = await fixture(t);
  const live = new SupervisorLiveController(application, new SupervisorLiveEventStream());
  const teamOf = async (id: string) =>
    (await owner.user.findUniqueOrThrow({ where: { id } })).teamId!;
  const held = async (agentId: string) => {
    const userId = randomUUID();
    await owner.user.create({
      data: {
        id: userId,
        tenantId: f.tenantId,
        teamId: await teamOf(agentId),
        role: 'SUPERVISOR',
        displayName: 'Supervisor',
        email: `${userId}@test.invalid`,
        passwordHash: 'unused',
      },
    });
    const snapshot = await live.snapshot({
      gatewayIdentity: { tenantId: f.tenantId, userId, roles: ['supervisor'] },
    } as never);
    return (snapshot.held ?? []).map((row) => [row.stage, row.agentName, row.queueName]);
  };
  const [first, target] = [f.service.agentIds[0]!, f.billing.agentIds[0]!];
  await f.first.transfer({ targetQueueId: undefined, targetAgentId: target });
  await f.flush();
  await f.hangUp();
  await f.flush();
  assert.deepEqual(await held(first), [['REQUEUED', 'Service agent 1', 'Service']]);
  assert.deepEqual(await held(target), [], 'the colleague has nothing to do with it any more');
  const next = await owner.interaction.findFirstOrThrow({
    where: { tenantId: f.tenantId, transferredFromInteractionId: f.interactionId },
  });
  const marks = await withTenantDatabaseTransaction(application, f.tenantId, (transaction) =>
    readTransferMarks(transaction, f.tenantId, [f.interactionId, next.id]),
  );
  assert.deepEqual(marks(f.interactionId), {
    transferredFrom: null,
    transferredTo: { kind: 'REQUEUED', agentName: null, queueName: 'Service' },
  });
  assert.deepEqual(marks(next.id).transferredFrom, {
    kind: 'REQUEUED',
    agentName: 'Service agent 1',
    queueName: 'Service',
  });
});
