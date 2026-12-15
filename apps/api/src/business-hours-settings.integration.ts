import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { BUSINESS_HOURS_LIMITS, BusinessHoursSettings } from './business-hours-settings.js';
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

// Monday 2026-12-14 10:00 in Bangkok
let now = new Date('2026-12-14T10:00:00+07:00');
const hours = new BusinessHoursSettings(application, () => now);
const flows = new FlowAuthoring(application);

const WEEKDAYS = [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' }));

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
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Hours Co',
      slug: `hours-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  return {
    tenantId,
    admin: await user(tenantId, 'ADMIN'),
    supervisor: await user(tenantId, 'SUPERVISOR'),
    agent: await user(tenantId, 'AGENT'),
  };
}

async function rejects(work: Promise<unknown>, code: string, field?: string) {
  await assert.rejects(
    work,
    (error: unknown) =>
      error instanceof FlowError &&
      error.code === code &&
      (field === undefined || error.detail.field === field),
  );
}

const auditActions = async (tenantId: string) =>
  (
    await owner.businessHoursAuditEvent.findMany({
      where: { tenantId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { action: true },
    })
  )
    .map((event) => event.action)
    .sort();

test('an admin manages schedules and closures; a supervisor only reads; an agent sees nothing', async () => {
  now = new Date('2026-12-14T10:00:00+07:00');
  const f = await fixture();
  const holidays = await hours.createClosureSet(f.admin, {
    name: 'Public holidays',
    closures: [
      { name: 'New year', startDate: '2026-12-31', endDate: '2027-01-01', recursYearly: true },
      {
        name: 'Early close',
        startDate: '2026-12-24',
        endDate: '2026-12-24',
        startTime: '12:00',
        endTime: '24:00',
      },
    ],
  });
  const office = await hours.create(f.admin, {
    name: 'Office',
    timezone: 'Asia/Bangkok',
    weekly: WEEKDAYS,
    status: 'ACTIVE',
    closureSetId: holidays.id,
  });
  const night = await hours.create(f.admin, {
    name: 'Night desk',
    timezone: 'Asia/Bangkok',
    weekly: [{ day: 1, open: '22:00', close: '02:00' }],
  });
  assert.equal(night.status, 'DRAFT');

  const listed = await hours.list(f.admin);
  assert.equal(listed.canEdit, true);
  assert.equal(listed.defaultTimezone, 'Asia/Bangkok');
  assert.deepEqual(listed.limits, BUSINESS_HOURS_LIMITS);
  assert.deepEqual(
    listed.schedules.map((s) => [s.name, s.status, s.closureSetId, s.open, s.changesAt]),
    [
      ['Night desk', 'DRAFT', null, false, '2026-12-14T15:00:00.000Z'],
      ['Office', 'ACTIVE', holidays.id, true, '2026-12-14T11:00:00.000Z'],
    ],
  );
  assert.equal(listed.closureSets.length, 1);
  assert.deepEqual(listed.closureSets[0]!.usedBy, [{ id: office.id, name: 'Office' }]);
  assert.deepEqual(
    listed.closureSets[0]!.closures.map((c) => [
      c.name,
      c.startDate,
      c.endDate,
      c.startTime,
      c.endTime,
      c.recursYearly,
    ]),
    [
      ['Early close', '2026-12-24', '2026-12-24', '12:00', '24:00', false],
      ['New year', '2026-12-31', '2027-01-01', null, null, true],
    ],
  );

  // the closures of the set close the schedule: Thursday 2026-12-24 at 13:00 and Friday 2027-01-01
  now = new Date('2026-12-24T13:00:00+07:00');
  let office2 = (await hours.list(f.admin)).schedules.find((s) => s.id === office.id)!;
  assert.deepEqual([office2.open, office2.changesAt], [false, '2026-12-25T02:00:00.000Z']);
  now = new Date('2027-01-01T10:00:00+07:00');
  office2 = (await hours.list(f.admin)).schedules.find((s) => s.id === office.id)!;
  assert.deepEqual([office2.open, office2.changesAt], [false, '2027-01-04T02:00:00.000Z']);
  now = new Date('2026-12-14T10:00:00+07:00');

  // a supervisor reads the same list and cannot change anything
  const read = await hours.list(f.supervisor);
  assert.equal(read.canEdit, false);
  assert.equal(read.schedules.length, 2);
  await rejects(
    hours.create(f.supervisor, { name: 'X', timezone: 'Asia/Bangkok', weekly: [] }),
    'FORBIDDEN',
  );
  await rejects(
    hours.save(f.supervisor, office.id, {
      timezone: 'Asia/Bangkok',
      weekly: [],
      status: 'ACTIVE',
    }),
    'FORBIDDEN',
  );
  await rejects(hours.remove(f.supervisor, night.id, {}), 'FORBIDDEN');
  await rejects(hours.createClosureSet(f.supervisor, { name: 'X' }), 'FORBIDDEN');
  await rejects(
    hours.saveClosureSet(f.supervisor, holidays.id, { name: 'X', closures: [] }),
    'FORBIDDEN',
  );
  await rejects(hours.removeClosureSet(f.supervisor, holidays.id, {}), 'FORBIDDEN');
  await rejects(hours.list(f.agent), 'FORBIDDEN');

  assert.deepEqual(await auditActions(f.tenantId), [
    'CLOSURE_SET_CREATED',
    'SCHEDULE_CREATED',
    'SCHEDULE_CREATED',
  ]);
});

test('input is validated, names are unique and a stale save is refused', async () => {
  const f = await fixture();
  const base = { name: 'Office', timezone: 'Asia/Bangkok', weekly: WEEKDAYS };
  await rejects(hours.create(f.admin, { ...base, name: ' ' }), 'VALIDATION_FAILED', 'name');
  await rejects(
    hours.create(f.admin, { ...base, timezone: 'Mars/Base' }),
    'VALIDATION_FAILED',
    'timezone',
  );
  await rejects(
    hours.create(f.admin, { ...base, weekly: [{ day: 8, open: '09:00', close: '18:00' }] }),
    'VALIDATION_FAILED',
    'weekly',
  );
  await rejects(hours.create(f.admin, { ...base, status: 'OPEN' }), 'VALIDATION_FAILED', 'status');
  await rejects(
    hours.create(f.admin, { ...base, closureSetId: randomUUID() }),
    'VALIDATION_FAILED',
    'closureSetId',
  );
  await rejects(
    hours.createClosureSet(f.admin, {
      name: 'Bad',
      closures: [{ name: 'Backwards', startDate: '2026-05-02', endDate: '2026-05-01' }],
    }),
    'VALIDATION_FAILED',
    'closures.0',
  );
  await rejects(
    hours.createClosureSet(f.admin, {
      name: 'Bad',
      closures: [
        { name: 'Half', startDate: '2026-05-01', endDate: '2026-05-01', startTime: '09:00' },
      ],
    }),
    'VALIDATION_FAILED',
    'closures.0',
  );
  await rejects(
    hours.createClosureSet(f.admin, {
      name: 'Bad',
      closures: [{ name: '', startDate: '2026-05-01', endDate: '2026-05-01' }],
    }),
    'VALIDATION_FAILED',
    'closures.0',
  );

  const office = await hours.create(f.admin, base);
  await rejects(hours.create(f.admin, base), 'NAME_TAKEN');
  const other = await hours.create(f.admin, { ...base, name: 'Other' });
  await rejects(
    hours.save(f.admin, other.id, { ...base, status: 'DRAFT', name: 'Office' }),
    'NAME_TAKEN',
  );
  const set = await hours.createClosureSet(f.admin, { name: 'Holidays' });
  await rejects(hours.createClosureSet(f.admin, { name: ' holidays ' }), 'NAME_TAKEN');

  // a save or a delete made against an older copy is refused
  const first = await hours.save(f.admin, office.id, {
    ...base,
    status: 'ACTIVE',
    expectedUpdatedAt: office.updatedAt,
  });
  await rejects(
    hours.save(f.admin, office.id, {
      ...base,
      status: 'DRAFT',
      expectedUpdatedAt: office.updatedAt,
    }),
    'REVISION_CONFLICT',
  );
  await rejects(
    hours.remove(f.admin, office.id, { expectedUpdatedAt: office.updatedAt }),
    'REVISION_CONFLICT',
  );
  assert.notEqual(first.updatedAt, office.updatedAt);
  const renamed = await hours.saveClosureSet(f.admin, set.id, {
    name: 'Holidays 2027',
    closures: [{ name: 'Labour day', startDate: '2027-05-01', endDate: '2027-05-01' }],
    expectedUpdatedAt: set.updatedAt,
  });
  assert.notEqual(renamed.updatedAt, set.updatedAt);
  await rejects(
    hours.saveClosureSet(f.admin, set.id, {
      name: 'Again',
      closures: [],
      expectedUpdatedAt: set.updatedAt,
    }),
    'REVISION_CONFLICT',
  );
  await rejects(
    hours.removeClosureSet(f.admin, set.id, { expectedUpdatedAt: set.updatedAt }),
    'REVISION_CONFLICT',
  );
  // saving a set replaces its closures
  const listed = await hours.list(f.admin);
  assert.deepEqual(
    listed.closureSets[0]!.closures.map((c) => c.name),
    ['Labour day'],
  );

  await rejects(hours.save(f.admin, randomUUID(), { ...base, status: 'ACTIVE' }), 'NOT_FOUND');
  await rejects(hours.remove(f.admin, 'not-a-uuid', {}), 'NOT_FOUND');
  await rejects(
    hours.saveClosureSet(f.admin, randomUUID(), { name: 'X', closures: [] }),
    'NOT_FOUND',
  );
});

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

test('what is in use cannot be deleted; deleting and unlinking are audited', async () => {
  const f = await fixture();
  const teamId = randomUUID();
  const queueId = randomUUID();
  await owner.team.create({ data: { id: teamId, tenantId: f.tenantId, name: 'Chat' } });
  await owner.queue.create({
    data: { id: queueId, tenantId: f.tenantId, teamId, name: 'Support', channels: ['WEBCHAT'] },
  });
  const set = await hours.createClosureSet(f.admin, { name: 'Holidays' });
  const schedule = await hours.create(f.admin, {
    name: 'Office',
    timezone: 'Asia/Bangkok',
    weekly: WEEKDAYS,
    status: 'ACTIVE',
    closureSetId: set.id,
  });
  const flow = await flows.create(f.admin, {
    name: 'Entry',
    family: 'CHAT',
    document: hoursFlow(queueId, schedule.id),
  });
  await flows.publish(f.admin, flow.id, {});

  // changing the closures changes what the published flow answers: its own history shows it,
  // under the same correlation id as the closure set's audit
  const current = (await hours.list(f.admin)).closureSets[0]!;
  await hours.saveClosureSet(f.admin, set.id, {
    name: 'Holidays',
    closures: [{ name: 'Stock count', startDate: '2026-12-24', endDate: '2026-12-24' }],
    expectedUpdatedAt: current.updatedAt,
  });
  const setAudit = await owner.businessHoursAuditEvent.findFirstOrThrow({
    where: { tenantId: f.tenantId, action: 'CLOSURE_SET_UPDATED' },
  });
  const flowAudit = await owner.flowAuditEvent.findFirstOrThrow({
    where: { tenantId: f.tenantId, flowId: flow.id, correlationId: setAudit.correlationId },
  });
  assert.deepEqual(flowAudit.detail, { closureSetId: set.id, businessHoursIds: [schedule.id] });

  // a schedule that a published flow reads, and a set that a schedule observes, stay
  await rejects(hours.remove(f.admin, schedule.id, {}), 'IN_USE');
  await rejects(hours.removeClosureSet(f.admin, set.id, {}), 'IN_USE');
  const listed = await hours.list(f.admin);
  assert.deepEqual(listed.schedules[0]!.usedBy, [{ id: flow.id, name: 'Entry', kind: 'FLOW' }]);

  // unlink the set, then it can go
  const unlinked = await hours.save(f.admin, schedule.id, {
    timezone: 'Asia/Bangkok',
    weekly: WEEKDAYS,
    status: 'ACTIVE',
    closureSetId: null,
  });
  // leaving `closureSetId` out keeps what is stored
  await hours.save(f.admin, schedule.id, {
    timezone: 'Asia/Bangkok',
    weekly: WEEKDAYS,
    status: 'ACTIVE',
    expectedUpdatedAt: unlinked.updatedAt,
  });
  assert.equal((await hours.list(f.admin)).schedules[0]!.closureSetId, null);
  const scheduleAudit = await owner.businessHoursAuditEvent.findFirstOrThrow({
    where: { tenantId: f.tenantId, action: 'SCHEDULE_UPDATED' },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
  });
  const scheduleFlowAudit = await owner.flowAuditEvent.findFirstOrThrow({
    where: { tenantId: f.tenantId, flowId: flow.id, correlationId: scheduleAudit.correlationId },
  });
  assert.equal((scheduleFlowAudit.detail as { closureSetId: unknown }).closureSetId, null);
  await hours.removeClosureSet(f.admin, set.id, {});
  assert.equal((await hours.list(f.admin)).closureSets.length, 0);

  // a schedule nothing reads can be deleted
  const spare = await hours.create(f.admin, {
    name: 'Spare',
    timezone: 'Asia/Bangkok',
    weekly: [],
  });
  await hours.remove(f.admin, spare.id, { expectedUpdatedAt: spare.updatedAt });
  assert.deepEqual(
    (await hours.list(f.admin)).schedules.map((s) => s.name),
    ['Office'],
  );

  assert.deepEqual(await auditActions(f.tenantId), [
    'CLOSURE_SET_CREATED',
    'CLOSURE_SET_DELETED',
    'CLOSURE_SET_UPDATED',
    'SCHEDULE_CREATED',
    'SCHEDULE_CREATED',
    'SCHEDULE_DELETED',
    'SCHEDULE_UPDATED',
    'SCHEDULE_UPDATED',
  ]);
  const deleted = await owner.businessHoursAuditEvent.findFirstOrThrow({
    where: { tenantId: f.tenantId, action: 'SCHEDULE_DELETED' },
  });
  assert.equal(deleted.actorUserId, f.admin.userId);
  assert.equal(deleted.targetType, 'SCHEDULE');
  assert.equal((deleted.before as { name: string }).name, 'Spare');
  assert.equal(deleted.after, null);
});

test('another tenant neither reads nor changes schedules, closures or their audit', async () => {
  const a = await fixture();
  const b = await fixture();
  const set = await hours.createClosureSet(a.admin, {
    name: 'Holidays',
    closures: [{ name: 'Day', startDate: '2026-05-01', endDate: '2026-05-01' }],
  });
  const schedule = await hours.create(a.admin, {
    name: 'Office',
    timezone: 'Asia/Bangkok',
    weekly: WEEKDAYS,
    closureSetId: set.id,
  });

  const other = await hours.list(b.admin);
  assert.deepEqual([other.schedules.length, other.closureSets.length], [0, 0]);
  await rejects(
    hours.save(b.admin, schedule.id, {
      timezone: 'Asia/Bangkok',
      weekly: [],
      status: 'ACTIVE',
    }),
    'NOT_FOUND',
  );
  await rejects(hours.remove(b.admin, schedule.id, {}), 'NOT_FOUND');
  await rejects(hours.saveClosureSet(b.admin, set.id, { name: 'Mine', closures: [] }), 'NOT_FOUND');
  await rejects(hours.removeClosureSet(b.admin, set.id, {}), 'NOT_FOUND');
  // a schedule of tenant B cannot observe a set of tenant A
  await rejects(
    hours.create(b.admin, {
      name: 'Office',
      timezone: 'Asia/Bangkok',
      weekly: [],
      closureSetId: set.id,
    }),
    'VALIDATION_FAILED',
    'closureSetId',
  );

  // row level security itself: under tenant B the application role sees none of tenant A's rows
  const seen = await withTenantDatabaseTransaction(application, b.tenantId, async (tx) => ({
    sets: await tx.businessClosureSet.count(),
    closures: await tx.businessClosure.count(),
    audit: await tx.businessHoursAuditEvent.count(),
  }));
  assert.deepEqual(seen, { sets: 0, closures: 0, audit: 0 });
  // and it cannot write a row for tenant A
  await assert.rejects(
    withTenantDatabaseTransaction(application, b.tenantId, (tx) =>
      tx.businessClosureSet.create({ data: { tenantId: a.tenantId, name: 'Planted' } }),
    ),
  );
  // without a tenant the application role sees nothing at all
  assert.equal(await application.businessClosureSet.count().catch(() => 0), 0);

  // the audit is append-only for the application role
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.businessHoursAuditEvent.deleteMany({ where: { tenantId: a.tenantId } }),
    ),
  );
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.businessHoursAuditEvent.updateMany({
        where: { tenantId: a.tenantId },
        data: { action: 'SCHEDULE_DELETED' },
      }),
    ),
  );
  assert.equal(await owner.businessHoursAuditEvent.count({ where: { tenantId: a.tenantId } }), 2);
});

test('the number of schedules and closure sets per tenant is capped', async () => {
  const f = await fixture();
  await owner.businessHours.createMany({
    data: Array.from({ length: BUSINESS_HOURS_LIMITS.schedules }, (_, index) => ({
      id: randomUUID(),
      tenantId: f.tenantId,
      name: `Schedule ${index}`,
      timezone: 'Asia/Bangkok',
      weekly: [],
    })),
  });
  await rejects(
    hours.create(f.admin, { name: 'One more', timezone: 'Asia/Bangkok', weekly: [] }),
    'LIMIT_REACHED',
  );
  await owner.businessClosureSet.createMany({
    data: Array.from({ length: BUSINESS_HOURS_LIMITS.closureSets }, (_, index) => ({
      tenantId: f.tenantId,
      name: `Set ${index}`,
    })),
  });
  await rejects(hours.createClosureSet(f.admin, { name: 'One more' }), 'LIMIT_REACHED');
  await rejects(
    hours.createClosureSet(f.admin, {
      name: 'Too long',
      closures: Array.from({ length: BUSINESS_HOURS_LIMITS.closuresPerSet + 1 }, () => ({
        name: 'Day',
        startDate: '2026-05-01',
        endDate: '2026-05-01',
      })),
    }),
    'VALIDATION_FAILED',
    'closures',
  );
});
