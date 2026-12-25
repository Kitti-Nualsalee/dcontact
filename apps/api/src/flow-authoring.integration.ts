import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { BusinessHoursSettings } from './business-hours-settings.js';
import { FlowAuthoring } from './flow-authoring.js';
import { FlowError } from './flow-errors.js';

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

const flows = new FlowAuthoring(application);
const hours = new BusinessHoursSettings(application);

async function user(tenantId: string, role: 'AGENT' | 'SUPERVISOR' | 'ADMIN') {
  const id = randomUUID();
  await owner.user.create({
    data: {
      id,
      tenantId,
      role,
      displayName: `${role} ${id.slice(0, 4)}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  return { tenantId, userId: id };
}

async function fixture() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const queueId = randomUUID();
  const scheduleId = randomUUID();
  const widgetId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Flow Co',
      slug: `flow-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Chat' } });
  await owner.queue.create({
    data: { id: queueId, tenantId, teamId, name: 'Support', channels: ['WEBCHAT', 'LINE'] },
  });
  await owner.businessHours.create({
    data: {
      id: scheduleId,
      tenantId,
      name: 'Office',
      timezone: 'Asia/Bangkok',
      weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' })),
    },
  });
  await owner.webchatWidget.create({
    data: { tenantId, id: widgetId, queueId, allowedOrigins: ['https://shop.test'], enabled: true },
  });
  return {
    tenantId,
    queueId,
    scheduleId,
    widgetId,
    admin: await user(tenantId, 'ADMIN'),
    supervisor: await user(tenantId, 'SUPERVISOR'),
    agent: await user(tenantId, 'AGENT'),
  };
}

function hoursFlow(queueId: string, scheduleId: string): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'hours', type: 'CONDITION', config: { kind: 'BUSINESS_HOURS', scheduleId } },
      { nodeId: 'queue', type: 'QUEUE', config: { queue: { value: queueId } } },
      { nodeId: 'closed', type: 'END', config: { text: { en: 'Closed' } } },
    ],
    edges: [
      { edgeId: 'a', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'hours' } },
      { edgeId: 'b', source: { nodeId: 'hours', portId: 'open' }, target: { nodeId: 'queue' } },
      { edgeId: 'c', source: { nodeId: 'hours', portId: 'closed' }, target: { nodeId: 'closed' } },
      { edgeId: 'd', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'closed' } },
    ],
    settings: { fallbackNodeId: 'queue' },
  };
}

async function rejects(work: Promise<unknown>, code: string) {
  await assert.rejects(work, (error: unknown) => error instanceof FlowError && error.code === code);
}

test('an admin creates, drafts, publishes and binds a flow; the audit records each step', async () => {
  const f = await fixture();
  const created = await flows.create(f.admin, { name: 'Support entry', family: 'CHAT' });
  assert.equal(created.draftVersion, 1);
  assert.equal(created.publishedVersion, null);

  const document = hoursFlow(f.queueId, f.scheduleId);
  const saved = await flows.saveDraft(f.admin, created.id, { document });
  // the schedule is still a draft from provisioning: publishing must wait until an admin activates it
  assert.ok(saved.diagnostics.some((d) => d.path === `references.businessHours.${f.scheduleId}`));
  await rejects(flows.publish(f.admin, created.id, {}), 'NOT_PUBLISHABLE');

  const listed = await hours.list(f.admin);
  const schedule = listed.schedules.find((s) => s.id === f.scheduleId)!;
  await hours.save(f.admin, f.scheduleId, {
    timezone: schedule.timezone,
    weekly: schedule.weekly,
    status: 'ACTIVE',
  });
  const published = await flows.publish(f.admin, created.id, { note: 'first' });
  assert.equal(published.status, 'PUBLISHED');

  // a schedule a published flow reads cannot go back to draft
  await rejects(
    hours.save(f.admin, f.scheduleId, { timezone: 'Asia/Bangkok', weekly: [], status: 'DRAFT' }),
    'VALIDATION_FAILED',
  );

  const bound = await flows.bindEntry(f.admin, 'WEBCHAT_WIDGET', f.widgetId, {
    flowId: created.id,
    expectedRevision: 1,
  });
  assert.equal(bound.flowId, created.id);
  assert.equal(bound.revision, 2);
  await rejects(
    flows.bindEntry(f.admin, 'WEBCHAT_WIDGET', f.widgetId, { flowId: null, expectedRevision: 1 }),
    'REVISION_CONFLICT',
  );

  const detail = await flows.detail(f.supervisor, created.id);
  assert.equal(detail.canEdit, false);
  assert.equal(detail.flow.publishedVersion, 1);
  assert.deepEqual(
    detail.flow.entries.map((e) => e.id),
    [f.widgetId],
  );

  const actions = await owner.flowAuditEvent.findMany({
    where: { tenantId: f.tenantId, flowId: created.id },
    orderBy: { occurredAt: 'asc' },
    select: { action: true },
  });
  assert.deepEqual(
    actions.map((a) => a.action),
    ['CREATED', 'DRAFT_SAVED', 'PUBLISHED', 'ENTRY_BOUND'],
  );
});

test('a new draft starts from the live version, and publishing it archives the old one', async () => {
  const f = await fixture();
  await owner.businessHours.update({ where: { id: f.scheduleId }, data: { status: 'ACTIVE' } });
  const created = await flows.create(f.admin, {
    name: 'Versions',
    family: 'CHAT',
    document: hoursFlow(f.queueId, f.scheduleId),
  });
  const v1 = await flows.publish(f.admin, created.id, {});
  await rejects(
    flows.saveDraft(f.admin, created.id, { document: hoursFlow(f.queueId, f.scheduleId) }),
    'NO_DRAFT',
  );
  const draft = await flows.createDraft(f.admin, created.id, { fromVersionId: v1.id });
  assert.equal(draft.version, 2);
  await rejects(flows.createDraft(f.admin, created.id, { fromVersionId: v1.id }), 'DRAFT_EXISTS');
  await flows.publish(f.admin, created.id, {});
  const detail = await flows.detail(f.admin, created.id);
  assert.deepEqual(
    detail.versions.map((v) => [v.version, v.status]),
    [
      [2, 'PUBLISHED'],
      [1, 'ARCHIVED'],
    ],
  );
  // rollback: publish the archived version again
  await flows.publish(f.admin, created.id, { versionId: v1.id });
  const rolled = await flows.detail(f.admin, created.id);
  assert.equal(rolled.flow.publishedVersion, 1);

  // a published version is read-only in the database as well: only a draft may be deleted
  await assert.rejects(
    withTenantDatabaseTransaction(application, f.tenantId, (tx) =>
      tx.flowVersion.delete({ where: { tenantId_id: { tenantId: f.tenantId, id: v1.id } } }),
    ),
  );
});

test('only admins write, a flow name is unique per tenant, and an unpublished flow cannot be bound', async () => {
  const f = await fixture();
  await rejects(flows.create(f.supervisor, { name: 'Nope', family: 'CHAT' }), 'FORBIDDEN');
  await rejects(flows.list(f.agent), 'FORBIDDEN');
  await rejects(flows.create(f.admin, { name: 'x', family: 'EMAIL' }), 'VALIDATION_FAILED');
  const created = await flows.create(f.admin, { name: 'Same', family: 'CHAT' });
  await rejects(flows.create(f.admin, { name: ' same ', family: 'CHAT' }), 'NAME_TAKEN');
  await rejects(
    flows.bindEntry(f.admin, 'WEBCHAT_WIDGET', f.widgetId, {
      flowId: created.id,
      expectedRevision: 1,
    }),
    'NOT_PUBLISHED',
  );
  // an inactive queue blocks publishing
  await owner.businessHours.update({ where: { id: f.scheduleId }, data: { status: 'ACTIVE' } });
  await owner.queue.update({ where: { id: f.queueId }, data: { isActive: false } });
  await flows.saveDraft(f.admin, created.id, { document: hoursFlow(f.queueId, f.scheduleId) });
  await rejects(flows.publish(f.admin, created.id, {}), 'NOT_PUBLISHABLE');
});

test('another tenant cannot read or bind the flow', async () => {
  const a = await fixture();
  const b = await fixture();
  const created = await flows.create(a.admin, { name: 'Private', family: 'CHAT' });
  await rejects(flows.detail(b.admin, created.id), 'NOT_FOUND');
  assert.equal((await flows.list(b.admin)).flows.length, 0);
  await rejects(
    flows.bindEntry(b.admin, 'WEBCHAT_WIDGET', b.widgetId, {
      flowId: created.id,
      expectedRevision: 1,
    }),
    'NOT_FOUND',
  );
  // RLS: the application role sees nothing of tenant A from tenant B's context
  const seen = await withTenantDatabaseTransaction(application, b.tenantId, (tx) =>
    tx.flow.count({ where: { id: created.id } }),
  );
  assert.equal(seen, 0);
});

/** A managed v1 number and queue of the tenant, and two prompt files. */
async function voiceFixture() {
  const f = await fixture();
  const [teamId, voiceQueueId, skillId, numberId, thaiClip, englishClip] = Array.from(
    { length: 6 },
    () => randomUUID(),
  ) as [string, string, string, string, string, string];
  const { tenantId } = f;
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Voice' } });
  await owner.skill.create({
    data: { id: skillId, tenantId, teamId, code: 'VOICE', name: 'Voice', voiceConfigVersion: 1 },
  });
  await owner.queue.create({
    data: {
      id: voiceQueueId,
      tenantId,
      teamId,
      name: 'Calls',
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
    },
  });
  await owner.queueSkill.create({
    data: { tenantId, queueId: voiceQueueId, skillId, minLevel: 1 },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${voiceQueueId}::uuid)`;
  await owner.voiceDestination.create({
    data: {
      id: numberId,
      tenantId,
      queueId: voiceQueueId,
      destination: '2000',
      voiceConfigVersion: 1,
    },
  });
  // a legacy number: the managed runtime does not answer it, so it cannot run a flow
  await owner.voiceDestination.create({
    data: { tenantId, queueId: voiceQueueId, destination: '2001' },
  });
  for (const [id, language] of [
    [thaiClip, 'th'],
    [englishClip, 'en'],
  ] as const)
    await owner.promptAsset.create({
      data: {
        tenantId,
        id,
        name: language,
        language,
        durationMs: 1_000,
        sizeBytes: 100,
        sha256: 'a'.repeat(64),
        createdByUserId: f.admin.userId,
        updatedByUserId: f.admin.userId,
      },
    });
  return { ...f, voiceQueueId, numberId, thaiClip, englishClip };
}

function greetingFlow(queueId: string, clip: string) {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'greet', type: 'PLAY', config: { audio: { th: [clip] } } },
      {
        nodeId: 'queue',
        type: 'QUEUE',
        config: { queue: { value: queueId }, waiting: { maxWaitSec: 60, audio: { th: [clip] } } },
      },
      { nodeId: 'bye', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'a', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'greet' } },
      { edgeId: 'b', source: { nodeId: 'greet', portId: 'next' }, target: { nodeId: 'queue' } },
      { edgeId: 'c', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'bye' } },
    ],
    settings: { fallbackNodeId: 'queue' },
  };
}

test('an admin publishes a voice flow and binds it to a managed number, and unbinds it again', async () => {
  const f = await voiceFixture();
  const options = await flows.options(f.admin);
  assert.deepEqual(
    options.queues.filter((queue) => queue.voice).map((queue) => queue.id),
    [f.voiceQueueId],
  );
  assert.deepEqual(
    options.entries.filter((entry) => entry.kind === 'VOICE_DESTINATION').map(({ name }) => name),
    ['2000'],
  );
  const flow = await flows.create(f.admin, {
    name: 'Calls',
    family: 'VOICE',
    document: greetingFlow(f.voiceQueueId, f.thaiClip),
  });
  const bind = (flowId: string | null, expectedRevision: number, actor = f.admin) =>
    flows.bindEntry(actor, 'VOICE_DESTINATION', f.numberId, { flowId, expectedRevision });
  await rejects(bind(flow.id, 1), 'NOT_PUBLISHED');
  await flows.publish(f.admin, flow.id, {});
  await rejects(bind(flow.id, 1, f.supervisor), 'FORBIDDEN');
  await rejects(bind(flow.id, 7), 'REVISION_CONFLICT');
  // a call of the queue is going on: it keeps what it started with, so the change does not wait for it
  await owner.interaction.create({
    data: {
      tenantId: f.tenantId,
      queueId: f.voiceQueueId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'QUEUED',
    },
  });
  // the voice runtime holds this lock for a moment in each of its transactions
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  const runtime = owner.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended('dc:v1:voice-config:' || ${f.tenantId}, 0))`;
    held();
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  await holding;
  const bound = await bind(flow.id, 1);
  await runtime;
  assert.equal(bound.flowId, flow.id);
  assert.equal(bound.revision, 2);
  assert.equal((await bind(flow.id, 2)).revision, 2, 'nothing to change');
  assert.equal((await flows.detail(f.admin, flow.id)).flow.entries[0]!.id, f.numberId);
  assert.equal((await bind(null, 2)).flowId, null);
  const actions = await owner.flowAuditEvent.findMany({
    where: { tenantId: f.tenantId, flowId: flow.id, action: { startsWith: 'ENTRY' } },
    orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(
    actions.map(({ action }) => action),
    ['ENTRY_BOUND', 'ENTRY_UNBOUND'],
  );
});

test('a number takes only voice flows, a widget only chat flows', async () => {
  const f = await voiceFixture();
  await owner.businessHours.update({ where: { id: f.scheduleId }, data: { status: 'ACTIVE' } });
  const chat = await flows.create(f.admin, {
    name: 'Chat',
    family: 'CHAT',
    document: hoursFlow(f.queueId, f.scheduleId),
  });
  const voice = await flows.create(f.admin, {
    name: 'Voice',
    family: 'VOICE',
    document: greetingFlow(f.voiceQueueId, f.thaiClip),
  });
  for (const { id } of [chat, voice]) await flows.publish(f.admin, id, {});
  await rejects(
    flows.bindEntry(f.admin, 'VOICE_DESTINATION', f.numberId, {
      flowId: chat.id,
      expectedRevision: 1,
    }),
    'FAMILY_MISMATCH',
  );
  await rejects(
    flows.bindEntry(f.admin, 'WEBCHAT_WIDGET', f.widgetId, {
      flowId: voice.id,
      expectedRevision: 1,
    }),
    'FAMILY_MISMATCH',
  );
});

test('the database itself refuses a flow on a number without an admin, or with anything else changed', async () => {
  const f = await voiceFixture();
  const voice = await flows.create(f.admin, {
    name: 'Voice',
    family: 'VOICE',
    document: greetingFlow(f.voiceQueueId, f.thaiClip),
  });
  await flows.publish(f.admin, voice.id, {});
  const change = (actor: string | null, extra: string, tenantId = f.tenantId, flowId = voice.id) =>
    withTenantDatabaseTransaction(application, tenantId, async (tx) => {
      if (actor) await tx.$executeRaw`SELECT set_config('app.flow_binding_actor',${actor},true)`;
      return tx.$executeRawUnsafe(
        `UPDATE voice_destinations SET flow_id='${flowId}'::uuid,config_revision=config_revision+1${extra} WHERE id='${f.numberId}'::uuid`,
      );
    });
  // #1372 6e a published voice subflow is never bound to a number, even when the API is passed by
  const subflow = await flows.create(f.admin, {
    name: 'Voice part',
    family: 'VOICE',
    kind: 'SUBFLOW',
    document: {
      schemaVersion: 'FLOW_AUTHORING_V1',
      family: 'VOICE',
      kind: 'SUBFLOW',
      contract: { inputs: [], outputs: [] },
      variables: [],
      trigger: { nodeId: 'start', type: 'TRIGGER' },
      nodes: [{ nodeId: 'back', type: 'END', config: {} }],
      edges: [
        { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'back' } },
      ],
      settings: { fallbackNodeId: 'back' },
    },
  });
  await flows.publish(f.admin, subflow.id, {});
  await assert.rejects(
    change(f.admin.userId, '', f.tenantId, subflow.id),
    /VOICE_CONFIG_V1_REQUIRED/,
  );
  await assert.rejects(
    owner.$executeRaw`UPDATE flows SET kind='FLOW' WHERE id=${subflow.id}::uuid`,
    /FLOW_KIND_FIXED/,
  );
  await assert.rejects(change(null, ''), /VOICE_CONFIG_V1_REQUIRED/);
  await assert.rejects(change(f.supervisor.userId, ''), /VOICE_CONFIG_V1_REQUIRED/);
  await assert.rejects(change(f.admin.userId, ',is_active=false'), /VOICE_CONFIG_V1_REQUIRED/);
  assert.equal(await change(f.admin.userId, '', (await fixture()).tenantId), 0, 'other tenant');
  assert.equal(await change(f.admin.userId, ''), 1);

  // a number outside managed voice configuration
  const plain = await fixture();
  const number = await owner.voiceDestination.create({
    data: { tenantId: plain.tenantId, destination: '2001', queueId: plain.queueId },
  });
  const flow = await flows.create(plain.admin, { name: 'Voice', family: 'VOICE' });
  await assert.rejects(
    withTenantDatabaseTransaction(application, plain.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.flow_binding_actor',${plain.admin.userId},true)`;
      return tx.$executeRaw`UPDATE voice_destinations SET flow_id=${flow.id}::uuid,config_revision=config_revision+1 WHERE id=${number.id}::uuid`;
    }),
    /VOICE_CONFIG_V1_REQUIRED/,
  );
});

test('a voice flow needs a queue that takes calls, and a file in the wrong language is pointed out', async () => {
  const f = await voiceFixture();
  const flow = await flows.create(f.admin, { name: 'Voice', family: 'VOICE' });
  const chatQueue = await flows.saveDraft(f.admin, flow.id, {
    document: greetingFlow(f.queueId, f.thaiClip),
  });
  assert.ok(chatQueue.diagnostics.some((d) => d.path === `references.queues.${f.queueId}`));
  await rejects(flows.publish(f.admin, flow.id, {}), 'NOT_PUBLISHABLE');
  const language = await flows.saveDraft(f.admin, flow.id, {
    document: greetingFlow(f.voiceQueueId, f.englishClip),
  });
  assert.deepEqual(
    language.diagnostics
      .filter((d) => d.code === 'PROMPT_LANGUAGE')
      .map((d) => [d.severity, d.nodeId, d.path]),
    [
      ['warning', 'greet', 'config.audio.th'],
      ['warning', 'queue', 'config.waiting.audio.th'],
    ],
  );
  await flows.publish(f.admin, flow.id, {}); // a warning does not block
});
