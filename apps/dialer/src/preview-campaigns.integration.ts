import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import {
  PreviewCampaigns,
  PreviewError,
  type PreviewActor,
  type PreviewCallPort,
  type PreviewDecision,
} from './preview-campaigns.js';

/** #1086 preview dialing against a real database through the application role (RLS on); calls are faked. */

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

// Monday 4 January 2027, 10:00 in Bangkok
let now = new Date('2027-01-04T03:00:00Z');
const placed: { recordId: string; destination: string; interactionId: string }[] = [];
const calls: PreviewCallPort = {
  async start(tx, input) {
    // the same session flag the managed runtime sets before writing a managed voice interaction
    await tx.$executeRaw`SELECT set_config('app.voice_managed_runtime','1',true)`;
    const interaction = await tx.interaction.create({
      data: {
        tenantId: input.tenantId,
        queueId: input.queueId,
        channel: 'VOICE',
        direction: 'OUTBOUND',
        state: 'ASSIGNED',
        agentId: input.agentId,
        contactId: input.contactId,
        metadata: { source: 'OUTBOUND_PREVIEW', recordId: input.recordId },
      },
    });
    placed.push({
      recordId: input.recordId,
      destination: input.destination,
      interactionId: interaction.id,
    });
    return { interactionId: interaction.id };
  },
};
const preview = new PreviewCampaigns(application, { calls, now: () => now });
const settled: [string, boolean][] = [];
const settle = async (reservationId: string, placedCall: boolean) => {
  settled.push([reservationId, placedCall]);
};
let decision: PreviewDecision['decision'] = 'ALLOW';
const decide = async () => ({
  decision,
  decisionId: randomUUID(),
  reasonCode: decision === 'ALLOW' ? 'ALLOWED' : `TEST_${decision}`,
  ...(decision === 'ALLOW' ? { reservationId: randomUUID() } : {}),
});

async function user(
  tenantId: string,
  role: 'ADMIN' | 'SUPERVISOR' | 'AGENT',
  teamId: string | null,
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
    },
  });
  if (role === 'AGENT')
    await owner.agentWorkSessionLease.create({
      data: {
        id: randomUUID(),
        tenantId,
        userId: id,
        surface: 'workspace',
        acquiredAt: now,
        heartbeatAt: now,
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
      },
    });
  return { tenantId, userId: id } satisfies PreviewActor;
}

async function tenant() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `ob-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  const care = randomUUID();
  const sales = randomUUID();
  await owner.team.createMany({
    data: [
      { id: care, tenantId, name: 'Care' },
      { id: sales, tenantId, name: 'Sales' },
    ],
  });
  const queueId = randomUUID();
  await owner.queue.create({
    data: {
      id: queueId,
      tenantId,
      teamId: care,
      name: 'Voice',
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
    },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${queueId}::uuid)`;
  const contacts: { id: string; identityId: string }[] = [];
  for (let index = 0; index < 3; index += 1) {
    const contactId = randomUUID();
    await owner.contact.create({
      data: { id: contactId, tenantId, displayName: `Customer ${index}` },
    });
    const identity = await owner.contactIdentity.create({
      data: { tenantId, contactId, type: 'PHONE', value: `12${String(index).padStart(2, '0')}` },
    });
    contacts.push({ id: contactId, identityId: identity.id });
  }
  return {
    tenantId,
    care,
    sales,
    queueId,
    contacts,
    admin: await user(tenantId, 'ADMIN', null),
    supervisor: await user(tenantId, 'SUPERVISOR', care),
    salesSupervisor: await user(tenantId, 'SUPERVISOR', sales),
    agent: await user(tenantId, 'AGENT', care),
    mate: await user(tenantId, 'AGENT', care),
    stranger: await user(tenantId, 'AGENT', sales),
  };
}

const settings = {
  name: 'Overdue December',
  purpose: 'COLLECTION',
  windowDays: [1, 2, 3, 4, 5],
  windowFrom: '09:00',
  windowTo: '18:00',
  timezone: 'Asia/Bangkok',
  maxAttempts: 2,
  minGapMinutes: 60,
};

async function code(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof PreviewError)
      return error.field ? `${error.code}:${error.field}` : error.code;
    throw error;
  }
  return 'NO_ERROR';
}

async function running(people: Awaited<ReturnType<typeof tenant>>) {
  const campaign = await preview.createCampaign(people.supervisor, {
    ...settings,
    queueId: people.queueId,
  });
  await preview.addContacts(people.supervisor, campaign.id, {
    contactIds: people.contacts.map((contact) => contact.id),
  });
  return preview.setStatus(people.supervisor, campaign.id, {
    status: 'RUNNING',
    expectedVersion: 1,
  });
}

test('a Supervisor builds a campaign of their own team; other teams and Agents cannot', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  const people = await tenant();
  assert.equal(
    await code(
      preview.createCampaign(people.supervisor, {
        ...settings,
        queueId: people.queueId,
        ownerTeamId: people.sales,
      }),
    ),
    'FORBIDDEN:ownerTeamId',
  );
  assert.equal(
    await code(
      preview.createCampaign(people.salesSupervisor, { ...settings, queueId: people.queueId }),
    ),
    'QUEUE_NOT_VOICE:queueId',
  );
  assert.equal(
    await code(preview.createCampaign(people.agent, { ...settings, queueId: people.queueId })),
    'FORBIDDEN',
  );
  const campaign = await preview.createCampaign(people.supervisor, {
    ...settings,
    queueId: people.queueId,
  });
  assert.deepEqual([campaign.status, campaign.ownerTeamId], ['DRAFT', people.care]);
  const added = await preview.addContacts(people.supervisor, campaign.id, {
    contactIds: [people.contacts[0]!.id, people.contacts[0]!.id, people.contacts[1]!.id],
  });
  assert.deepEqual(added, { added: 2, alreadyIn: 0 });
  assert.deepEqual(
    await preview.addContacts(people.supervisor, campaign.id, {
      contactIds: [people.contacts[1]!.id],
    }),
    { added: 0, alreadyIn: 1 },
  );
  assert.equal((await preview.listCampaigns(people.salesSupervisor)).length, 0);
  assert.equal((await preview.listCampaigns(people.admin)).length, 1);
  assert.equal(
    await code(preview.listRecords(people.salesSupervisor, campaign.id)),
    'CAMPAIGN_NOT_FOUND',
  );
  assert.equal(
    await code(
      preview.setStatus(people.supervisor, campaign.id, { status: 'PAUSED', expectedVersion: 1 }),
    ),
    'STATUS_NOT_ALLOWED:status',
  );
  // a draft has nothing to hand out
  assert.equal(await preview.next(people.agent), null);
});

test('Agents of the team take records one at a time, never the same one, and only inside the window', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  const people = await tenant();
  await running(people);
  const first = await preview.next(people.agent);
  assert.ok(first);
  assert.equal(first.status, 'HELD');
  assert.equal(first.contactName, 'Customer 0');
  assert.deepEqual(
    first.numbers.map((number) => number.dialable),
    [true],
  );
  // asking again returns the record already held
  assert.equal((await preview.next(people.agent))!.id, first.id);
  const second = await preview.next(people.mate);
  assert.notEqual(second!.id, first.id);
  assert.equal(await preview.next(people.stranger), null);
  // outside the window nothing is handed out
  now = new Date('2027-01-04T12:00:00Z');
  const late = await tenant();
  await running(late);
  assert.equal(await preview.next(late.agent), null);
  // a hold that runs out goes back
  now = new Date('2027-01-04T03:20:00Z');
  await preview.maintain(people.tenantId, settle);
  const records = (await preview.listRecords(people.supervisor, first.campaignId)).records;
  assert.ok(records.every((row) => row.status === 'READY'));
});

test('a skip returns the record after the gap without using an attempt', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  const people = await tenant();
  await running(people);
  const held = (await preview.next(people.agent))!;
  assert.equal(
    await code(
      preview.skip(people.agent, held.id, { expectedVersion: held.version, reasonCode: 'BORED' }),
    ),
    'INVALID_INPUT:reasonCode',
  );
  const skipped = await preview.skip(people.agent, held.id, {
    expectedVersion: held.version,
    reasonCode: 'NOT_NOW',
  });
  assert.deepEqual(
    [skipped.status, skipped.attempts, skipped.nextAttemptAt],
    ['READY', 0, '2027-01-04T04:00:00.000Z'],
  );
  // the next record is another customer until the gap has passed
  const next = (await preview.next(people.agent))!;
  assert.notEqual(next.id, held.id);
  assert.equal(
    await code(
      preview.skip(people.mate, next.id, { expectedVersion: next.version, reasonCode: 'NOT_NOW' }),
    ),
    'RECORD_NOT_FOUND',
  );
});

test('every call asks Governance; ALLOW dials, BLOCK suppresses, DEFER reschedules', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  const people = await tenant();
  await running(people);

  decision = 'BLOCK';
  const blocked = (await preview.next(people.agent))!;
  const result = await preview.dial(
    people.agent,
    blocked.id,
    { expectedVersion: blocked.version, identityId: blocked.numbers[0]!.identityId },
    decide,
    settle,
  );
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.record.status, 'SUPPRESSED');

  decision = 'DEFER';
  const deferred = (await preview.next(people.agent))!;
  const later = await preview.dial(
    people.agent,
    deferred.id,
    { expectedVersion: deferred.version, identityId: deferred.numbers[0]!.identityId },
    decide,
    settle,
  );
  assert.deepEqual(
    [later.status, later.record.status, later.record.attempts],
    ['DEFERRED', 'READY', 0],
  );

  decision = 'ALLOW';
  const allowed = (await preview.next(people.agent))!;
  // a number of another customer is refused
  assert.equal(
    await code(
      preview.dial(
        people.agent,
        allowed.id,
        { expectedVersion: allowed.version, identityId: blocked.numbers[0]!.identityId },
        decide,
        settle,
      ),
    ),
    'NUMBER_NOT_FOUND:identityId',
  );
  const dialing = await preview.dial(
    people.agent,
    allowed.id,
    { expectedVersion: allowed.version, identityId: allowed.numbers[0]!.identityId },
    decide,
    settle,
  );
  assert.equal(dialing.status, 'DIALING');
  assert.deepEqual([dialing.record.status, dialing.record.attempts], ['DIALING', 1]);
  assert.equal(placed.at(-1)!.destination, '1202');
});

test('after the call: unanswered retries then runs out, answered closes on the recorded result', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  decision = 'ALLOW';
  const people = await tenant();
  const campaign = await running(people);

  // not answered: back after the gap, attempt used
  const held = (await preview.next(people.agent))!;
  const first = await preview.dial(
    people.agent,
    held.id,
    { expectedVersion: held.version, identityId: held.numbers[0]!.identityId },
    decide,
    settle,
  );
  assert.equal(first.status, 'DIALING');
  const interactionId = (first as { interactionId: string }).interactionId;
  await owner.interaction.update({ where: { id: interactionId }, data: { state: 'ABANDONED' } });
  await preview.maintain(people.tenantId, settle);
  let rows = (await preview.listRecords(people.supervisor, campaign.id)).records;
  let row = rows.find((item) => item.id === held.id)!;
  assert.deepEqual([row.status, row.attempts, row.lastReasonCode], ['READY', 1, 'NOT_CONNECTED']);
  assert.equal(settled.at(-1)![1], false);

  // second attempt answered and wrapped up as needing follow-up: retried; but attempts are now 2 of 2
  now = new Date('2027-01-04T04:05:00Z');
  const again = (await preview.next(people.agent))!;
  assert.equal(again.id, held.id);
  const second = await preview.dial(
    people.agent,
    again.id,
    { expectedVersion: again.version, identityId: again.numbers[0]!.identityId },
    decide,
    settle,
  );
  const secondCall = (second as { interactionId: string }).interactionId;
  await owner.interaction.update({
    where: { id: secondCall },
    data: { state: 'ACTIVE', answeredAt: now },
  });
  await preview.maintain(people.tenantId, settle);
  assert.equal(settled.at(-1)![1], true);
  row = (await preview.listRecords(people.supervisor, campaign.id)).records.find(
    (item) => item.id === held.id,
  )!;
  assert.equal(row.status, 'CONNECTED');
  // the Agent cannot take another record while this one waits for its result
  assert.equal((await preview.next(people.agent))!.id, held.id);
  // the Agent records the result: the call completes with the disposition and its wrap-up row together
  await owner.$transaction([
    owner.interaction.update({
      where: { id: secondCall },
      data: { state: 'COMPLETED', wrapUpCode: 'FOLLOW_UP_REQUIRED' },
    }),
    owner.interactionWrapupResult.create({
      data: {
        interactionId: secondCall,
        tenantId: people.tenantId,
        ownerAgentId: people.agent.userId,
        disposition: 'FOLLOW_UP_REQUIRED',
        note: 'unused',
        commandId: randomUUID(),
      },
    }),
  ]);
  await preview.maintain(people.tenantId, settle);
  rows = (await preview.listRecords(people.supervisor, campaign.id)).records;
  row = rows.find((item) => item.id === held.id)!;
  assert.deepEqual([row.status, row.lastDisposition], ['EXHAUSTED', 'FOLLOW_UP_REQUIRED']);
  const counts = (await preview.listCampaigns(people.supervisor))[0]!.counts;
  assert.equal(counts.EXHAUSTED, 1);
});

test('an expired hold cannot be dialed and the round gives it back; a dial never confirmed is given back', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  decision = 'ALLOW';
  const people = await tenant();
  await running(people);
  const held = (await preview.next(people.agent))!;
  now = new Date(now.getTime() + 16 * 60_000);
  // the hold ran out: dialing is refused even before the round runs
  assert.equal(
    await code(
      preview.dial(
        people.agent,
        held.id,
        { expectedVersion: held.version, identityId: held.numbers[0]!.identityId },
        decide,
        settle,
      ),
    ),
    'NOT_HELD',
  );
  await preview.maintain(people.tenantId, settle);
  let row = await owner.obPreviewRecord.findUniqueOrThrow({ where: { id: held.id } });
  assert.deepEqual([row.status, row.heldByUserId], ['READY', null]);

  // the runtime never confirms a dial: after five minutes it comes back with no attempt used
  const again = (await preview.next(people.agent))!;
  const dialed = await preview.dial(
    people.agent,
    again.id,
    { expectedVersion: again.version, identityId: again.numbers[0]!.identityId },
    decide,
    settle,
  );
  assert.equal(dialed.status, 'DIALING');
  await preview.maintain(people.tenantId, settle);
  row = await owner.obPreviewRecord.findUniqueOrThrow({ where: { id: again.id } });
  assert.equal(row.status, 'DIALING');
  now = new Date(now.getTime() + 6 * 60_000);
  const before = settled.length;
  await preview.maintain(people.tenantId, settle);
  row = await owner.obPreviewRecord.findUniqueOrThrow({ where: { id: again.id } });
  assert.deepEqual(
    [row.status, row.attempts, row.lastReasonCode, row.heldByUserId],
    ['READY', 0, 'DIAL_UNCONFIRMED', null],
  );
  assert.deepEqual(
    settled.slice(before).map((item) => item[1]),
    [false],
  );
});

test('only a managed voice queue that records voice results can carry a campaign', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  const people = await tenant();
  // a queue whose calls end without a voice result would leave answered records waiting forever
  const legacy = randomUUID();
  await owner.queue.create({
    data: {
      id: legacy,
      tenantId: people.tenantId,
      teamId: people.care,
      name: 'Old',
      channels: ['VOICE'],
    },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${people.tenantId}::uuid,${legacy}::uuid)`.catch(
    () => undefined,
  );
  assert.equal(
    await code(preview.createCampaign(people.supervisor, { ...settings, queueId: legacy })),
    'QUEUE_NOT_VOICE:queueId',
  );
  const options = await preview.options(people.supervisor);
  assert.deepEqual(
    options.teams.flatMap((team) => team.queues.map((queue) => queue.id)),
    [people.queueId],
  );
});

test('with Customer 360 wired, only customers the team may work with are added and called', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  decision = 'ALLOW';
  const people = await tenant();
  const allowed = new Set([people.contacts[0]!.id]);
  const scoped = new PreviewCampaigns(application, {
    calls,
    now: () => now,
    customerAccess: async (_tx, team, contactId) =>
      team.teamId === people.care && allowed.has(contactId),
  });
  const campaign = await scoped.createCampaign(people.supervisor, {
    ...settings,
    queueId: people.queueId,
  });
  assert.equal(
    await code(
      scoped.addContacts(people.supervisor, campaign.id, {
        contactIds: people.contacts.map((contact) => contact.id),
      }),
    ),
    'CUSTOMER_NOT_ALLOWED:contactIds',
  );
  await scoped.addContacts(people.supervisor, campaign.id, {
    contactIds: [people.contacts[0]!.id],
  });
  await scoped.setStatus(people.supervisor, campaign.id, { status: 'RUNNING', expectedVersion: 1 });
  const held = (await scoped.next(people.agent))!;
  // the team loses the customer after it was added: the call is refused
  allowed.clear();
  assert.equal(
    await code(
      scoped.dial(
        people.agent,
        held.id,
        { expectedVersion: held.version, identityId: held.numbers[0]!.identityId },
        decide,
        settle,
      ),
    ),
    'CUSTOMER_NOT_ALLOWED:contactIds',
  );
});

test('tenant isolation: another tenant sees nothing and the timeline cannot be rewritten', async () => {
  now = new Date('2027-01-04T03:00:00Z');
  const mine = await tenant();
  const other = await tenant();
  const campaign = await running(mine);
  assert.deepEqual(await preview.listCampaigns(other.admin), []);
  assert.equal(await code(preview.listRecords(other.admin, campaign.id)), 'CAMPAIGN_NOT_FOUND');
  assert.equal(await preview.next(other.agent), null);
  await assert.rejects(
    application.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SELECT set_config('app.tenant_id', $1, true)", mine.tenantId);
      await tx.$executeRawUnsafe('UPDATE ob_preview_events SET kind = kind');
    }),
    /permission denied/,
  );
});
