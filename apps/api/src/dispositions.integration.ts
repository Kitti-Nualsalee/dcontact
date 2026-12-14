import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@d-contact/db';
import { saveAgentWrapup } from './agent-wrapup-v1.js';
import { readAgentHistory } from './agent-history.js';
import {
  createDisposition,
  createDispositionSet,
  deleteDispositionSet,
  listDispositions,
  makeDefaultDispositionSet,
  readAgentDispositionChoices,
  saveQueueDispositions,
  updateDisposition,
  updateDispositionSet,
} from './dispositions.js';

const BILLING_TH = 'สอบถามบิล'; // allow-thai: Thai disposition name fixture
const REFUND_TH = 'รอคืนเงิน'; // allow-thai: Thai disposition name fixture
const REFUNDED_TH = 'คืนเงินแล้ว'; // allow-thai: Thai disposition name fixture

const owner = new PrismaClient();
// The application role does not bypass RLS, as in production.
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

const code = (expected: string, status?: number) => (error: unknown) => {
  assert.ok(error instanceof HttpException, String(error));
  const body = error.getResponse() as { code?: string };
  assert.equal(body.code, expected);
  if (status !== undefined) assert.equal(error.getStatus(), status);
  return true;
};

async function fixture() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const voiceQueue = randomUUID();
  const salesQueue = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Dispositions',
      slug: `dispositions-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Support' } });
  for (const [id, name] of [
    [voiceQueue, 'Voice'],
    [salesQueue, 'Sales'],
  ] as const)
    await owner.queue.create({
      data: { id, tenantId, teamId, name, voiceWrapupPolicy: 'VOICE_NOTE_V1' },
    });
  const user = async (role: 'ADMIN' | 'SUPERVISOR' | 'AGENT') => {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role,
        displayName: role,
        email: `${id}@test.invalid`,
        passwordHash: 'unused',
      },
    });
    return { tenantId, userId: id };
  };
  const admin = await user('ADMIN');
  const supervisor = await user('SUPERVISOR');
  const agent = await user('AGENT');
  await owner.agentStateLog.create({
    data: { tenantId, userId: agent.userId, state: 'AVAILABLE' },
  });
  const work = (queueId: string | null = voiceQueue) =>
    owner.interaction.create({
      data: {
        tenantId,
        agentId: agent.userId,
        ...(queueId ? { queueId } : {}),
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'WRAPUP',
      },
    });
  return { tenantId, voiceQueue, salesQueue, admin, supervisor, agent, work };
}

test('a tenant starts with the two original outcomes in a default set, and Agents see them', async () => {
  const f = await fixture();
  const list = await listDispositions(application, f.supervisor);
  assert.equal(list.canEdit, false);
  assert.deepEqual(list.dispositions.map((item) => [item.code, item.outcomeKind]).sort(), [
    ['CUSTOMER_ASSISTED', 'CUSTOMER_ASSISTED'],
    ['FOLLOW_UP_REQUIRED', 'FOLLOW_UP_REQUIRED'],
  ]);
  assert.equal(list.sets.length, 1);
  assert.equal(list.sets[0]!.isDefault, true);
  assert.equal(
    list.queues.every((queue) => queue.setId === null && queue.required),
    true,
  );
  // reading twice does not seed twice
  assert.equal((await listDispositions(application, f.admin)).dispositions.length, 2);

  const interaction = await f.work();
  const choices = await readAgentDispositionChoices(application, f.agent, interaction.id);
  assert.equal(choices.required, true);
  assert.equal(choices.defaultDispositionId, null);
  assert.deepEqual(
    choices.dispositions.map((item) => item.code),
    ['CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED'],
  );
});

test('the legacy wrap-up body still records the outcome kind, as the disposition of the same code once seeded', async () => {
  const f = await fixture();
  const before = await saveAgentWrapup(application, f.agent, (await f.work()).id, {
    commandId: randomUUID(),
    disposition: 'CUSTOMER_ASSISTED',
    note: 'done',
  });
  // nothing is seeded by the legacy path: the tenant has no dispositions yet
  assert.equal(before.dispositionCode, null);
  assert.equal(await owner.disposition.count({ where: { tenantId: f.tenantId } }), 0);
  await listDispositions(application, f.admin);
  const saved = await saveAgentWrapup(application, f.agent, (await f.work()).id, {
    commandId: randomUUID(),
    disposition: 'CUSTOMER_ASSISTED',
    note: 'done',
  });
  assert.equal(saved.disposition, 'CUSTOMER_ASSISTED');
  // recorded as the offered disposition of the same code, so reports do not split it in two
  assert.equal(saved.dispositionCode, 'CUSTOMER_ASSISTED');
  assert.equal(saved.dispositionName?.en, 'Customer assisted');
});

test('an Admin builds category › disposition, a set bound to a queue, and the Agent records from it', async () => {
  const f = await fixture();
  const billing = await createDisposition(
    application,
    f.admin,
    {
      code: 'BILLING_QUESTION',
      nameTh: BILLING_TH,
      nameEn: 'Billing question',
      category: 'Billing',
      outcomeKind: 'CUSTOMER_ASSISTED',
    },
    'c1',
  );
  const refund = await createDisposition(
    application,
    f.admin,
    {
      code: 'REFUND_PENDING',
      nameTh: REFUND_TH,
      nameEn: 'Refund pending',
      category: 'Billing',
      outcomeKind: 'FOLLOW_UP_REQUIRED',
    },
    'c2',
  );
  await assert.rejects(
    createDisposition(
      application,
      f.admin,
      { code: 'BILLING_QUESTION', nameTh: 'x', nameEn: 'x', outcomeKind: 'CUSTOMER_ASSISTED' },
      'c3',
    ),
    code('CODE_TAKEN', 409),
  );
  await assert.rejects(
    createDisposition(
      application,
      f.admin,
      { code: 'bad code', nameTh: 'x', nameEn: 'x', outcomeKind: 'CUSTOMER_ASSISTED' },
      'c3',
    ),
    code('VALIDATION_FAILED', 400),
  );
  await assert.rejects(
    createDisposition(
      application,
      f.supervisor,
      { code: 'NOPE', nameTh: 'x', nameEn: 'x', outcomeKind: 'CUSTOMER_ASSISTED' },
      'c3',
    ),
    code('FORBIDDEN', 403),
  );

  const set = await createDispositionSet(
    application,
    f.admin,
    { name: 'Billing', items: [refund.id, billing.id] },
    'c4',
  );
  const binding = await saveQueueDispositions(
    application,
    f.admin,
    f.voiceQueue,
    { expectedUpdatedAt: null, setId: set.id, required: false, defaultDispositionId: billing.id },
    'c5',
  );
  assert.equal(binding.setId, set.id);
  await assert.rejects(
    saveQueueDispositions(
      application,
      f.admin,
      f.voiceQueue,
      { expectedUpdatedAt: null, setId: set.id, required: true, defaultDispositionId: null },
      'c6',
    ),
    code('STALE', 409),
  );

  // the bound queue offers the set in its order; another queue still offers the default set
  const interaction = await f.work();
  const choices = await readAgentDispositionChoices(application, f.agent, interaction.id);
  assert.deepEqual(
    choices.dispositions.map((item) => item.code),
    ['REFUND_PENDING', 'BILLING_QUESTION'],
  );
  assert.equal(choices.required, false);
  assert.equal(choices.defaultDispositionId, billing.id);
  const other = await f.work(f.salesQueue);
  assert.deepEqual(
    (await readAgentDispositionChoices(application, f.agent, other.id)).dispositions.map(
      (item) => item.code,
    ),
    ['CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED'],
  );

  // a disposition the queue does not offer is refused
  const defaultCode = (await listDispositions(application, f.admin)).dispositions.find(
    (item) => item.code === 'CUSTOMER_ASSISTED',
  )!;
  await assert.rejects(
    saveAgentWrapup(application, f.agent, interaction.id, {
      commandId: randomUUID(),
      dispositionId: defaultCode.id,
      note: 'x',
    }),
    code('DISPOSITION_NOT_OFFERED', 422),
  );
  const commandId = randomUUID();
  const saved = await saveAgentWrapup(application, f.agent, interaction.id, {
    commandId,
    dispositionId: refund.id,
    note: 'refund requested',
  });
  assert.equal(saved.disposition, 'FOLLOW_UP_REQUIRED');
  assert.equal(saved.dispositionCode, 'REFUND_PENDING');
  assert.deepEqual(saved.dispositionName, { th: REFUND_TH, en: 'Refund pending' });
  // a replay of the same command answers the same result
  assert.equal(
    (
      await saveAgentWrapup(application, f.agent, interaction.id, {
        commandId,
        dispositionId: refund.id,
        note: 'refund requested',
      })
    ).dispositionCode,
    'REFUND_PENDING',
  );
  const event = await owner.interactionEvent.findFirst({
    where: {
      tenantId: f.tenantId,
      interactionId: interaction.id,
      type: 'interaction.wrapup_completed',
    },
  });
  assert.deepEqual(event!.payload, {
    disposition: 'FOLLOW_UP_REQUIRED',
    dispositionCode: 'REFUND_PENDING',
    commandId,
  });

  // an optional choice records the queue default when the Agent picks nothing
  const quiet = await f.work();
  const fallback = await saveAgentWrapup(application, f.agent, quiet.id, {
    commandId: randomUUID(),
    note: 'ok',
  });
  assert.equal(fallback.dispositionCode, 'BILLING_QUESTION');
  assert.equal(fallback.disposition, 'CUSTOMER_ASSISTED');

  // a rename later does not change history
  await updateDisposition(
    application,
    f.admin,
    refund.id,
    {
      expectedUpdatedAt: refund.updatedAt,
      nameTh: REFUNDED_TH,
      nameEn: 'Refunded',
      category: 'Billing',
      outcomeKind: 'FOLLOW_UP_REQUIRED',
      enabled: true,
    },
    'c7',
  );
  const history = await readAgentHistory(application, f.agent, { limit: '10' });
  const row = history.items.find((item) => item.interactionId === interaction.id)!;
  assert.deepEqual(row.dispositionName, { th: REFUND_TH, en: 'Refund pending' });
  assert.equal(row.disposition, 'FOLLOW_UP_REQUIRED');

  const audit = await owner.dispositionAuditEvent.findMany({
    where: { tenantId: f.tenantId },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    audit.map((event) => event.action),
    [
      'DISPOSITION_CREATED',
      'DISPOSITION_CREATED',
      'SET_CREATED',
      'QUEUE_BINDING_SAVED',
      'DISPOSITION_UPDATED',
    ],
  );
});

test('a disabled disposition is no longer offered, and a queue default cannot be disabled or removed', async () => {
  const f = await fixture();
  const kept = await createDisposition(
    application,
    f.admin,
    { code: 'KEPT', nameTh: 'k', nameEn: 'Kept', outcomeKind: 'CUSTOMER_ASSISTED' },
    'c',
  );
  const gone = await createDisposition(
    application,
    f.admin,
    { code: 'GONE', nameTh: 'g', nameEn: 'Gone', outcomeKind: 'CUSTOMER_ASSISTED' },
    'c',
  );
  const set = await createDispositionSet(
    application,
    f.admin,
    { name: 'Two', items: [kept.id, gone.id] },
    'c',
  );
  await saveQueueDispositions(
    application,
    f.admin,
    f.voiceQueue,
    { expectedUpdatedAt: null, setId: set.id, required: false, defaultDispositionId: kept.id },
    'c',
  );
  const interaction = await f.work();
  await updateDisposition(
    application,
    f.admin,
    gone.id,
    {
      expectedUpdatedAt: gone.updatedAt,
      nameTh: 'g',
      nameEn: 'Gone',
      category: null,
      outcomeKind: 'CUSTOMER_ASSISTED',
      enabled: false,
    },
    'c',
  );
  assert.deepEqual(
    (await readAgentDispositionChoices(application, f.agent, interaction.id)).dispositions.map(
      (item) => item.code,
    ),
    ['KEPT'],
  );
  await assert.rejects(
    saveAgentWrapup(application, f.agent, interaction.id, {
      commandId: randomUUID(),
      dispositionId: gone.id,
      note: 'x',
    }),
    code('DISPOSITION_NOT_OFFERED', 422),
  );
  await assert.rejects(
    updateDisposition(
      application,
      f.admin,
      kept.id,
      {
        expectedUpdatedAt: kept.updatedAt,
        nameTh: 'k',
        nameEn: 'Kept',
        category: null,
        outcomeKind: 'CUSTOMER_ASSISTED',
        enabled: false,
      },
      'c',
    ),
    code('DISPOSITION_IS_DEFAULT', 409),
  );
  // a set that would offer nothing enabled is refused; so is dropping a queue's default
  await assert.rejects(
    updateDispositionSet(
      application,
      f.admin,
      set.id,
      { expectedUpdatedAt: set.updatedAt, name: 'Two', items: [gone.id] },
      'c',
    ),
    code('SET_WOULD_BE_EMPTY', 409),
  );
  const third = await createDisposition(
    application,
    f.admin,
    { code: 'THIRD', nameTh: 't', nameEn: 'Third', outcomeKind: 'CUSTOMER_ASSISTED' },
    'c',
  );
  await assert.rejects(
    updateDispositionSet(
      application,
      f.admin,
      set.id,
      { expectedUpdatedAt: set.updatedAt, name: 'Two', items: [third.id] },
      'c',
    ),
    code('DISPOSITION_IS_DEFAULT', 409),
  );
  // the last enabled disposition of a set cannot be disabled
  const lone = await createDispositionSet(
    application,
    f.admin,
    { name: 'Lone', items: [third.id] },
    'c',
  );
  assert.equal(lone.items.length, 1);
  await assert.rejects(
    updateDisposition(
      application,
      f.admin,
      third.id,
      {
        expectedUpdatedAt: third.updatedAt,
        nameTh: 't',
        nameEn: 'Third',
        category: null,
        outcomeKind: 'CUSTOMER_ASSISTED',
        enabled: false,
      },
      'c',
    ),
    code('SET_WOULD_BE_EMPTY', 409),
  );
  await assert.rejects(
    updateDisposition(
      application,
      f.admin,
      kept.id,
      {
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        nameTh: 'k',
        nameEn: 'Kept',
        category: null,
        outcomeKind: 'CUSTOMER_ASSISTED',
        enabled: true,
      },
      'c',
    ),
    code('STALE', 409),
  );
});

test('a set in use or the default set cannot be deleted; another set can become the default', async () => {
  const f = await fixture();
  const list = await listDispositions(application, f.admin);
  const defaultSet = list.sets[0]!;
  await assert.rejects(
    deleteDispositionSet(application, f.admin, defaultSet.id, 'c'),
    code('DEFAULT_SET', 409),
  );
  const extra = await createDispositionSet(
    application,
    f.admin,
    { name: 'Extra', items: [list.dispositions[0]!.id] },
    'c',
  );
  await saveQueueDispositions(
    application,
    f.admin,
    f.salesQueue,
    { expectedUpdatedAt: null, setId: extra.id, required: true, defaultDispositionId: null },
    'c',
  );
  await assert.rejects(
    deleteDispositionSet(application, f.admin, extra.id, 'c'),
    code('SET_IN_USE', 409),
  );
  const made = await makeDefaultDispositionSet(application, f.admin, extra.id, 'c');
  assert.equal(made.isDefault, true);
  const after = await listDispositions(application, f.admin);
  assert.equal(after.sets.filter((set) => set.isDefault).length, 1);
  assert.equal(
    await deleteDispositionSet(application, f.admin, defaultSet.id, 'c').then((r) => r.deleted),
    true,
  );
  // work without a queue is offered the new default
  const interaction = await f.work(null);
  assert.deepEqual(
    (await readAgentDispositionChoices(application, f.agent, interaction.id)).dispositions.map(
      (item) => item.id,
    ),
    [list.dispositions[0]!.id],
  );
});

test('another tenant sees none of it', async () => {
  const f = await fixture();
  const other = await fixture();
  await createDisposition(
    application,
    f.admin,
    { code: 'MINE', nameTh: 'm', nameEn: 'Mine', outcomeKind: 'CUSTOMER_ASSISTED' },
    'c',
  );
  const theirs = await listDispositions(application, other.admin);
  assert.equal(
    theirs.dispositions.some((item) => item.code === 'MINE'),
    false,
  );
  assert.equal(
    theirs.queues.some((queue) => queue.queueId === f.voiceQueue),
    false,
  );
  const mine = (await listDispositions(application, f.admin)).dispositions.find(
    (item) => item.code === 'MINE',
  )!;
  await assert.rejects(
    updateDisposition(
      application,
      other.admin,
      mine.id,
      {
        expectedUpdatedAt: mine.updatedAt,
        nameTh: 'x',
        nameEn: 'x',
        category: null,
        outcomeKind: 'CUSTOMER_ASSISTED',
        enabled: true,
      },
      'c',
    ),
    code('NOT_FOUND', 404),
  );
  await assert.rejects(
    saveQueueDispositions(
      application,
      other.admin,
      f.voiceQueue,
      { expectedUpdatedAt: null, setId: null, required: true, defaultDispositionId: null },
      'c',
    ),
    code('NOT_FOUND', 404),
  );
  const interaction = await f.work();
  await assert.rejects(
    readAgentDispositionChoices(application, other.agent, interaction.id),
    code('INTERACTION_NOT_FOUND', 404),
  );
});
