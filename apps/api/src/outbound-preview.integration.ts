import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@d-contact/db';
import type { AuthorizationOutcome, AuthorizeAndReserveInput } from '@d-contact/cxa-contracts';
import { PreviewCampaigns } from '@d-contact/dialer';
import type { CallbackGovernance } from './agent-callbacks-api.js';
import type { CaseCustomerAccess } from './agent-cases-api.js';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import {
  AgentPreviewController,
  OutboundPreviewCampaignsController,
  maintainOutboundPreview,
  managedPreviewCalls,
} from './outbound-preview-api.js';

/**
 * #1086 preview dialing through the HTTP controllers against a real database (RLS, the application role) and the
 * real managed voice path of apps/router; Contact Governance and Customer 360 access are fakes.
 */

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
after(async () => {
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

class FakeGovernance implements CallbackGovernance {
  decision: AuthorizationOutcome['decision'] = 'ALLOW';
  asked: AuthorizeAndReserveInput[] = [];
  released: string[] = [];
  confirmed: string[] = [];
  async authorizeAndReserve(_tenantId: string, input: AuthorizeAndReserveInput) {
    this.asked.push(input);
    const reservationId = this.decision === 'ALLOW' ? randomUUID() : undefined;
    return {
      decisionId: randomUUID(),
      decision: this.decision,
      reasonCode: this.decision === 'ALLOW' ? 'ALLOWED' : `TEST_${this.decision}`,
      policyVersion: 1,
      trace: [],
      ...(reservationId ? { reservationId } : {}),
    } satisfies AuthorizationOutcome;
  }
  async changeReservationState(_tenantId: string, reservationId: string, command: unknown) {
    (command === 'CONFIRM' ? this.confirmed : this.released).push(reservationId);
    return {};
  }
}

let extension = 1300;
async function user(
  tenantId: string,
  teamId: string | null,
  role: 'AGENT' | 'SUPERVISOR' | 'ADMIN',
) {
  const id = randomUUID();
  await owner.user.create({
    data: {
      id,
      tenantId,
      teamId,
      role,
      displayName: `${role} ${id.slice(0, 4)}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
      extension: String((extension += 1)),
    },
  });
  if (role === 'AGENT')
    await owner.agentStateLog.create({ data: { tenantId, userId: id, state: 'AVAILABLE' } });
  return id;
}

const request = (tenantId: string, userId: string) =>
  ({ gatewayIdentity: { tenantId, userId }, correlationId: 'test' }) as AuthenticatedGatewayRequest;

async function fixture(visible = false) {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const otherTeamId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `ob-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Care' } });
  await owner.team.create({ data: { id: otherTeamId, tenantId, name: 'Sales' } });
  await owner.queue.create({
    data: {
      id: queueId,
      tenantId,
      teamId,
      name: 'Voice',
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
    },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${queueId}::uuid)`;
  const destinationId = randomUUID();
  await owner.voiceDestination.create({
    data: { id: destinationId, tenantId, queueId, destination: '2000' },
  });
  await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason,destination_pool)
    VALUES(${tenantId}::uuid,1,'UAT_EXPLICIT',10,10,10,10,'test',clock_timestamp(),'test','test',${JSON.stringify([{ destinationId, telephonyNodeId: 'fs-test' }])}::jsonb)`;
  await owner.$executeRaw`INSERT INTO voice_managed_runtime_readiness(tenant_id,telephony_node_id,version,direct_wired,expires_at)
    VALUES(${tenantId}::uuid,'fs-test',1,true,clock_timestamp()+interval '1 hour')`;

  const supervisor = await user(tenantId, teamId, 'SUPERVISOR');
  const agent = await user(tenantId, teamId, 'AGENT');
  const salesAgent = await user(tenantId, otherTeamId, 'AGENT');
  const contactId = randomUUID();
  await owner.contact.create({ data: { id: contactId, tenantId, displayName: 'Khun Malee' } });
  const phone = await owner.contactIdentity.create({
    data: {
      tenantId,
      contactId,
      type: 'PHONE',
      value: `1${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`,
    },
  });
  await owner.agentWorkSessionLease.create({
    data: {
      id: randomUUID(),
      tenantId,
      userId: agent,
      surface: 'workspace',
      acquiredAt: new Date(),
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    },
  });

  const governance = new FakeGovernance();
  const scope = { visible };
  const access: CaseCustomerAccess = async (_tx, actor) => scope.visible && actor.teamId === teamId;
  const preview = new PreviewCampaigns(application, {
    calls: managedPreviewCalls,
    customerAccess: (tx, team, contactId) =>
      access(
        tx,
        { tenantId: team.tenantId, userId: '', role: 'AGENT', teamId: team.teamId },
        contactId,
      ),
  });
  const consoleApi = new OutboundPreviewCampaignsController(preview, application, access);
  const agentApi = new AgentPreviewController(preview, application, governance, access);
  return {
    tenantId,
    teamId,
    queueId,
    supervisor,
    agent,
    salesAgent,
    contactId,
    phone,
    governance,
    preview,
    consoleApi,
    agentApi,
    as: (userId: string) => request(tenantId, userId),
    scope,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** a running campaign open around the clock with the customer in it */
async function running(f: Fixture, purpose = 'COLLECTION') {
  const campaign = await f.consoleApi.create(f.as(f.supervisor), {
    name: 'Overdue',
    queueId: f.queueId,
    purpose,
    windowDays: [1, 2, 3, 4, 5, 6, 7],
    windowFrom: '00:00',
    windowTo: '23:59',
    timezone: 'UTC',
    maxAttempts: 2,
    minGapMinutes: 30,
  });
  assert.deepEqual(
    await f.consoleApi.addContacts(f.as(f.supervisor), campaign.id, { contactIds: [f.contactId] }),
    { added: 1, alreadyIn: 0 },
  );
  return f.consoleApi.status(f.as(f.supervisor), campaign.id, {
    status: 'RUNNING',
    expectedVersion: campaign.version,
  });
}

async function status(work: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof HttpException, String(error));
    const body = error.getResponse() as { code?: string };
    return { status: error.getStatus(), code: body.code };
  }
  assert.fail('expected a refusal');
}

test('the form offers the Supervisor their own team and its managed voice queue', async () => {
  const f = await fixture();
  const options = await f.consoleApi.options(f.as(f.supervisor));
  assert.equal(options.role, 'SUPERVISOR');
  assert.deepEqual(options.teams, [
    { id: f.teamId, name: 'Care', queues: [{ id: f.queueId, name: 'Voice' }] },
  ]);
  assert.deepEqual(await status(f.consoleApi.options(f.as(f.agent))), {
    status: 403,
    code: 'FORBIDDEN',
  });
});

test('an Agent calls the next record through managed voice after Governance allows it with the campaign purpose', async () => {
  const f = await fixture(true);
  await running(f);
  const { record } = await f.agentApi.next(f.as(f.agent));
  assert.ok(record);
  assert.equal(record.customerVisible, true);
  assert.equal(record.contactName, 'Khun Malee');
  assert.deepEqual(record.numbers, [
    { identityId: f.phone.id, value: f.phone.value, dialable: true, blockedReason: null },
  ]);
  // another team's Agent gets nothing from this campaign
  assert.deepEqual(await f.agentApi.next(f.as(f.salesAgent)), { record: null });

  const dialing = await f.agentApi.dial(f.as(f.agent), record.id, {
    expectedVersion: record.version,
    identityId: f.phone.id,
  });
  assert.equal(dialing.status, 'DIALING');
  const asked = f.governance.asked.at(-1)!;
  assert.equal(asked.purpose, 'COLLECTION');
  assert.equal(asked.channel, 'VOICE');
  assert.equal(asked.source, 'OUTBOUND_PREVIEW');
  assert.equal(asked.sourceId, record.id);
  const interactionId = dialing.status === 'DIALING' ? dialing.interactionId : '';
  const call = await owner.interaction.findUniqueOrThrow({ where: { id: interactionId } });
  assert.equal(call.direction, 'OUTBOUND');
  assert.equal(call.agentId, f.agent);
  assert.equal(call.queueId, f.queueId);
  const metadata = call.metadata as Record<string, unknown>;
  assert.equal(metadata.source, 'OUTBOUND_PREVIEW');

  // the Agent did not answer D-Phone: the round puts the record back and gives the reservation back
  await owner.interaction.update({ where: { id: interactionId }, data: { state: 'ABANDONED' } });
  await maintainOutboundPreview(application, f.preview, f.governance);
  const row = await owner.obPreviewRecord.findUniqueOrThrow({ where: { id: record.id } });
  assert.equal(row.status, 'READY');
  assert.equal(row.attempts, 1);
  assert.equal(f.governance.released.length, 1);
  assert.equal(f.governance.confirmed.length, 0);
});

test('customers outside the Customer 360 scope of the team cannot be added, shown or called', async () => {
  const f = await fixture(false);
  const campaign = await f.consoleApi.create(f.as(f.supervisor), {
    name: 'Overdue',
    queueId: f.queueId,
    purpose: 'SERVICE',
    windowDays: [1, 2, 3, 4, 5, 6, 7],
    windowFrom: '00:00',
    windowTo: '23:59',
    timezone: 'UTC',
    maxAttempts: 2,
    minGapMinutes: 30,
  });
  assert.deepEqual(
    await status(
      f.consoleApi.addContacts(f.as(f.supervisor), campaign.id, { contactIds: [f.contactId] }),
    ),
    { status: 403, code: 'CUSTOMER_NOT_ALLOWED' },
  );
  // the team had the customer when it was added, then lost it
  f.scope.visible = true;
  await f.consoleApi.addContacts(f.as(f.supervisor), campaign.id, { contactIds: [f.contactId] });
  await f.consoleApi.status(f.as(f.supervisor), campaign.id, {
    status: 'RUNNING',
    expectedVersion: campaign.version,
  });
  f.scope.visible = false;
  const { record } = await f.agentApi.next(f.as(f.agent));
  assert.ok(record);
  assert.equal(record.customerVisible, false);
  assert.equal(record.contactName, null);
  assert.deepEqual(record.numbers, [
    { identityId: f.phone.id, value: null, dialable: true, blockedReason: null },
  ]);
  assert.deepEqual(
    await status(
      f.agentApi.dial(f.as(f.agent), record.id, {
        expectedVersion: record.version,
        identityId: f.phone.id,
      }),
    ),
    { status: 403, code: 'CUSTOMER_NOT_ALLOWED' },
  );
  assert.equal(f.governance.asked.length, 0);
  const { items } = await f.consoleApi.records(f.as(f.supervisor), campaign.id, undefined);
  assert.equal(items[0]!.contactName, null);
  assert.equal(items[0]!.customerVisible, false);
});

test('Governance BLOCK suppresses the record without a call; skip needs a known reason', async () => {
  const f = await fixture(true);
  const campaign = await running(f);
  let { record } = await f.agentApi.next(f.as(f.agent));
  assert.ok(record);
  assert.deepEqual(
    await status(f.agentApi.skip(f.as(f.agent), record.id, { expectedVersion: record.version })),
    { status: 400, code: 'INVALID_INPUT' },
  );
  const skipped = await f.agentApi.skip(f.as(f.agent), record.id, {
    expectedVersion: record.version,
    reasonCode: 'NOT_NOW',
  });
  assert.equal(skipped.record.status, 'READY');
  // skipped records come back after the gap, not at once
  assert.deepEqual(await f.agentApi.next(f.as(f.agent)), { record: null });
  await owner.obPreviewRecord.update({
    where: { id: record.id },
    data: { nextAttemptAt: new Date(Date.now() - 1000) },
  });
  ({ record } = await f.agentApi.next(f.as(f.agent)));
  assert.ok(record);
  f.governance.decision = 'BLOCK';
  const blocked = await f.agentApi.dial(f.as(f.agent), record.id, {
    expectedVersion: record.version,
    identityId: f.phone.id,
  });
  assert.equal(blocked.status, 'BLOCKED');
  const [listed] = (await f.consoleApi.records(f.as(f.supervisor), campaign.id, 'SUPPRESSED'))
    .items;
  assert.equal(listed?.id, record.id);
  assert.equal(listed?.contactName, 'Khun Malee');
  assert.equal(await owner.interaction.count({ where: { tenantId: f.tenantId } }), 0);
});

test('refusals map to HTTP: other team 404, stale version 409, wrong role 403, bad status filter 400', async () => {
  const f = await fixture(true);
  const campaign = await running(f);
  const sales = await user(f.tenantId, null, 'SUPERVISOR');
  assert.deepEqual(await status(f.consoleApi.records(f.as(sales), campaign.id, undefined)), {
    status: 403,
    code: 'TEAM_REQUIRED',
  });
  assert.deepEqual(await status(f.consoleApi.records(f.as(f.supervisor), campaign.id, 'NOPE')), {
    status: 400,
    code: 'INVALID_INPUT',
  });
  assert.deepEqual(await status(f.consoleApi.list(f.as(f.agent))), {
    status: 403,
    code: 'FORBIDDEN',
  });
  const { record } = await f.agentApi.next(f.as(f.agent));
  assert.ok(record);
  assert.deepEqual(
    await status(f.agentApi.release(f.as(f.agent), record.id, { expectedVersion: 99 })),
    { status: 409, code: 'VERSION_CONFLICT' },
  );
  assert.deepEqual(
    await status(f.agentApi.release(f.as(f.salesAgent), record.id, { expectedVersion: 1 })),
    { status: 404, code: 'RECORD_NOT_FOUND' },
  );
});
