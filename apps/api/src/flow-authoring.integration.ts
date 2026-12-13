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
  await rejects(flows.create(f.admin, { name: 'x', family: 'VOICE' }), 'VALIDATION_FAILED');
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
