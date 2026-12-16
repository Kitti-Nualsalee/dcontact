import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { PrismaClient } from '@d-contact/db';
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
    status: 'REQUESTED',
    reason: null,
    queueName: 'Billing',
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
