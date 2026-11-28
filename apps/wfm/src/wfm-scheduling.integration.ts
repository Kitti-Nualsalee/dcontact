import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { WfmError, WfmScheduling, type WfmActor } from './wfm-scheduling.js';

/** #1073 WFM W1 against a real database, through the application role that does not bypass RLS. */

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

let now = new Date('2027-01-01T00:00:00Z');
const wfm = new WfmScheduling(application, () => now);

async function user(tenantId: string, role: 'ADMIN' | 'AGENT' | 'SUPERVISOR', isActive = true) {
  const id = randomUUID();
  await owner.user.create({
    data: {
      id,
      tenantId,
      role,
      isActive,
      displayName: `${role} ${id.slice(0, 4)}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  return id;
}

async function tenant() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `wfm-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  const admin: WfmActor = { tenantId, userId: await user(tenantId, 'ADMIN') };
  return {
    tenantId,
    admin,
    agentA: await user(tenantId, 'AGENT'),
    agentB: await user(tenantId, 'AGENT'),
  };
}

const THAI_RULES = {
  maxHoursPerDay: 8,
  maxHoursPerWeek: 48,
  minRestBetweenShiftsHours: 11,
  maxConsecutiveWorkDays: 6,
  minDaysOffPerWeek: 1,
  breakAfterHours: 5,
  minBreakMinutes: 60,
};
const LUNCH = { activity: 'LUNCH', offsetMin: 240, durationMin: 60 };

async function site(admin: WfmActor, timezone = 'Asia/Bangkok', rules: object = THAI_RULES) {
  const ruleSet = await wfm.createLaborRuleSet(admin, { name: `Rules ${randomUUID()}`, rules });
  const created = await wfm.createSite(admin, {
    name: `Site ${randomUUID().slice(0, 8)}`,
    timezone,
    laborRuleSetId: ruleSet.id,
  });
  const day = await wfm.createShiftTemplate(admin, {
    siteId: created.id,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 540,
    segments: [LUNCH],
  });
  const night = await wfm.createShiftTemplate(admin, {
    siteId: created.id,
    code: 'N',
    name: 'Night',
    startLocal: '22:00',
    durationMin: 540,
    segments: [LUNCH],
  });
  return { site: created, ruleSet, day, night };
}

async function code(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof WfmError) return error.field ? `${error.code}:${error.field}` : error.code;
    throw error;
  }
  return 'NO_ERROR';
}

test('site: IANA timezone only, unique name, timezone frozen once a schedule exists', async () => {
  const { admin } = await tenant();
  assert.equal(
    await code(wfm.createSite(admin, { name: 'HQ', timezone: '+07:00' })),
    'INVALID_INPUT:timezone',
  );
  assert.equal(
    await code(
      wfm.createSite(admin, { name: 'HQ', timezone: 'Asia/Bangkok', laborRuleSetId: randomUUID() }),
    ),
    'LABOR_RULE_SET_NOT_FOUND:laborRuleSetId',
  );
  const hq = await wfm.createSite(admin, { name: 'HQ', timezone: 'Asia/Bangkok' });
  assert.equal(
    await code(wfm.createSite(admin, { name: 'HQ', timezone: 'Asia/Bangkok' })),
    'NAME_TAKEN:name',
  );
  const moved = await wfm.updateSite(admin, hq.id, {
    timezone: 'Asia/Singapore',
    expectedVersion: 1,
  });
  assert.deepEqual([moved.timezone, moved.version], ['Asia/Singapore', 2]);
  assert.equal(
    await code(wfm.updateSite(admin, hq.id, { name: 'X', expectedVersion: 1 })),
    'VERSION_CONFLICT',
  );
  await wfm.createSchedule(admin, {
    siteId: hq.id,
    name: 'January',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-31',
  });
  assert.equal(
    await code(wfm.updateSite(admin, hq.id, { timezone: 'Asia/Bangkok', expectedVersion: 2 })),
    'INVALID_INPUT:timezone',
  );
});

test('labor rules and templates are validated before they are stored', async () => {
  const { admin } = await tenant();
  assert.equal(
    await code(wfm.createLaborRuleSet(admin, { name: 'TH', rules: { maxHoursADay: 8 } })),
    'INVALID_LABOR_RULES:maxHoursADay',
  );
  const { site: hq, day } = await site(admin);
  assert.equal(
    await code(
      wfm.createShiftTemplate(admin, {
        siteId: hq.id,
        code: 'D1',
        name: 'Again',
        startLocal: '09:00',
        durationMin: 540,
      }),
    ),
    'CODE_TAKEN:code',
  );
  assert.equal(
    await code(
      wfm.createShiftTemplate(admin, {
        siteId: hq.id,
        code: 'D2',
        name: 'Day',
        startLocal: '09:00',
        durationMin: 540,
        segments: [{ activity: 'COACHING', offsetMin: 60, durationMin: 30 }],
      }),
    ),
    'INVALID_SEGMENTS:segments.0.activity',
  );
  assert.equal(
    await code(
      wfm.createActivityType(admin, {
        code: 'LUNCH',
        name: 'L',
        isPaid: true,
        isProductive: false,
      }),
    ),
    'CODE_TAKEN:code',
  );
  await wfm.createActivityType(admin, {
    code: 'COACHING',
    name: 'Coaching',
    isPaid: true,
    isProductive: false,
  });
  const updated = await wfm.updateShiftTemplate(admin, day.id, {
    expectedVersion: 1,
    segments: [LUNCH, { activity: 'COACHING', offsetMin: 60, durationMin: 30 }],
  });
  assert.deepEqual(
    updated.segments.map((segment) => segment.activity),
    ['COACHING', 'LUNCH'],
  );
  assert.equal((await wfm.listActivityTypes(admin)).length, 7);
});

test('schedule: at most four weeks, no shared date with another schedule of the site', async () => {
  const { admin } = await tenant();
  const { site: hq } = await site(admin);
  const create = (periodStart: string, periodEnd: string) =>
    wfm.createSchedule(admin, { siteId: hq.id, name: 'Plan', periodStart, periodEnd });
  assert.equal(await code(create('2027-01-04', '2027-02-01')), 'INVALID_INPUT:periodEnd');
  assert.equal(await code(create('2027-01-10', '2027-01-04')), 'INVALID_INPUT:periodEnd');
  await create('2027-01-04', '2027-01-31');
  assert.equal(
    await code(create('2027-01-31', '2027-02-06')),
    'SCHEDULE_PERIOD_OVERLAP:periodStart',
  );
  const next = await create('2027-02-01', '2027-02-28');
  assert.deepEqual([next.status, next.version, next.hasUnpublishedChanges], ['DRAFT', 1, false]);
});

test('plan by hand, see violations, publish, and the agent sees only their own published shifts', async () => {
  const { tenantId, admin, agentA, agentB } = await tenant();
  const { site: hq, day, night } = await site(admin);
  const schedule = await wfm.createSchedule(admin, {
    siteId: hq.id,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  const inactive = await user(tenantId, 'AGENT', false);
  const set = (changes: object[]) => wfm.setAssignments(admin, schedule.id, { changes });
  assert.equal(
    await code(set([{ userId: agentA, dateLocal: '2027-01-11', templateId: day.id }])),
    'DATE_OUTSIDE_PERIOD:changes.0.dateLocal',
  );
  assert.equal(
    await code(set([{ userId: inactive, dateLocal: '2027-01-04', templateId: day.id }])),
    'AGENT_NOT_FOUND:changes.0.userId',
  );
  assert.equal(
    await code(set([{ userId: admin.userId, dateLocal: '2027-01-04', templateId: day.id }])),
    'AGENT_NOT_FOUND:changes.0.userId',
  );
  assert.equal(
    await code(set([{ userId: agentA, dateLocal: '2027-01-04', templateId: randomUUID() }])),
    'TEMPLATE_NOT_FOUND:changes.0.templateId',
  );

  // night on Monday ends 07:00 Tuesday, the day shift starts 09:00: two hours of rest where eleven are required
  const draft = await set([
    { userId: agentA, dateLocal: '2027-01-04', templateId: night.id },
    { userId: agentA, dateLocal: '2027-01-05', templateId: day.id },
    { userId: agentB, dateLocal: '2027-01-04', templateId: day.id },
  ]);
  assert.equal(draft.version, 2);
  assert.deepEqual(
    draft.violations.map((violation) => [violation.code, violation.userId, violation.dateLocal]),
    [['MIN_REST_BETWEEN_SHIFTS', agentA, '2027-01-05']],
  );
  // nothing is visible to the agent while the schedule is a draft
  assert.deepEqual(await wfm.myShifts({ tenantId, userId: agentB }), []);
  try {
    await wfm.publish(admin, schedule.id, { expectedVersion: 2 });
    assert.fail('publish must be refused');
  } catch (error) {
    assert.ok(error instanceof WfmError);
    assert.equal(error.code, 'SCHEDULE_HAS_VIOLATIONS');
    assert.equal(error.violations?.length, 1);
  }
  assert.equal((await wfm.getSchedule(admin, schedule.id)).status, 'DRAFT');

  const fixed = await set([{ userId: agentA, dateLocal: '2027-01-04', templateId: null }]);
  assert.deepEqual(fixed.violations, []);
  assert.equal(
    await code(wfm.publish(admin, schedule.id, { expectedVersion: 2 })),
    'VERSION_CONFLICT',
  );
  const published = await wfm.publish(admin, schedule.id, { expectedVersion: fixed.version });
  assert.deepEqual(
    [published.status, published.publishedVersion, published.hasUnpublishedChanges],
    ['PUBLISHED', 3, false],
  );

  const mine = await wfm.myShifts({ tenantId, userId: agentA });
  assert.deepEqual(
    mine.map((shift) => [
      shift.dateLocal,
      shift.startUtc,
      shift.endUtc,
      shift.templateCode,
      shift.timezone,
    ]),
    [['2027-01-05', '2027-01-05T02:00:00.000Z', '2027-01-05T11:00:00.000Z', 'D1', 'Asia/Bangkok']],
  );
  assert.deepEqual(mine[0]!.segments, [
    { activity: 'LUNCH', startUtc: '2027-01-05T06:00:00.000Z', endUtc: '2027-01-05T07:00:00.000Z' },
  ]);
  assert.equal((await wfm.myShifts({ tenantId, userId: agentB })).length, 1);

  // an edit after publish stays invisible until it is published again
  const edited = await set([{ userId: agentB, dateLocal: '2027-01-06', templateId: day.id }]);
  assert.deepEqual([edited.status, edited.hasUnpublishedChanges], ['PUBLISHED', true]);
  assert.equal((await wfm.myShifts({ tenantId, userId: agentB })).length, 1);
  await wfm.publish(admin, schedule.id, { expectedVersion: edited.version });
  assert.equal((await wfm.myShifts({ tenantId, userId: agentB })).length, 2);

  // the agent's view starts now and ends four weeks ahead
  now = new Date('2027-01-05T12:00:00Z');
  assert.deepEqual(
    (await wfm.myShifts({ tenantId, userId: agentB })).map((shift) => shift.dateLocal),
    ['2027-01-06'],
  );
  now = new Date('2026-12-01T00:00:00Z');
  assert.deepEqual(await wfm.myShifts({ tenantId, userId: agentB }), []);
  now = new Date('2027-01-01T00:00:00Z');
});

test('a template edit does not move shifts already planned', async () => {
  const { admin, agentA } = await tenant();
  const { site: hq, day } = await site(admin);
  const schedule = await wfm.createSchedule(admin, {
    siteId: hq.id,
    name: 'Week',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  await wfm.setAssignments(admin, schedule.id, {
    changes: [{ userId: agentA, dateLocal: '2027-01-04', templateId: day.id }],
  });
  await wfm.updateShiftTemplate(admin, day.id, { expectedVersion: 1, startLocal: '10:00' });
  const detail = await wfm.getSchedule(admin, schedule.id);
  assert.equal(detail.assignments[0]!.startLocal, '09:00');
  await wfm.updateShiftTemplate(admin, day.id, { expectedVersion: 2, isActive: false });
  assert.equal(
    await code(
      wfm.setAssignments(admin, schedule.id, {
        changes: [{ userId: agentA, dateLocal: '2027-01-05', templateId: day.id }],
      }),
    ),
    'TEMPLATE_INACTIVE:changes.0.templateId',
  );
});

test('shifts published by another site count: the same agent cannot be double booked', async () => {
  const { tenantId, admin, agentA } = await tenant();
  const bangkok = await site(admin);
  const london = await site(admin, 'Europe/London', {});
  const period = { periodStart: '2027-01-04', periodEnd: '2027-01-10' };
  const first = await wfm.createSchedule(admin, {
    siteId: bangkok.site.id,
    name: 'BKK',
    ...period,
  });
  const one = await wfm.setAssignments(admin, first.id, {
    changes: [{ userId: agentA, dateLocal: '2027-01-04', templateId: bangkok.day.id }],
  });
  await wfm.publish(admin, first.id, { expectedVersion: one.version });

  // London 09:00–18:00 is 09:00–18:00 UTC in January; Bangkok's shift ended at 11:00 UTC
  const second = await wfm.createSchedule(admin, {
    siteId: london.site.id,
    name: 'LON',
    ...period,
  });
  const two = await wfm.setAssignments(admin, second.id, {
    changes: [{ userId: agentA, dateLocal: '2027-01-04', templateId: london.day.id }],
  });
  assert.deepEqual(
    two.violations.map((violation) => violation.code),
    ['SHIFT_OVERLAP'],
  );
  assert.equal(
    await code(wfm.publish(admin, second.id, { expectedVersion: two.version })),
    'SCHEDULE_HAS_VIOLATIONS',
  );
  assert.equal((await wfm.myShifts({ tenantId, userId: agentA })).length, 1);
});

test('publish converts wall clock with the zone rules of each date', async () => {
  const { tenantId, admin, agentA } = await tenant();
  const { site: london, night } = await site(admin, 'Europe/London', {});
  const schedule = await wfm.createSchedule(admin, {
    siteId: london.id,
    name: 'Clock change',
    periodStart: '2027-03-26',
    periodEnd: '2027-03-28',
  });
  const draft = await wfm.setAssignments(admin, schedule.id, {
    changes: [
      { userId: agentA, dateLocal: '2027-03-26', templateId: night.id },
      { userId: agentA, dateLocal: '2027-03-27', templateId: night.id },
    ],
  });
  await wfm.publish(admin, schedule.id, { expectedVersion: draft.version });
  now = new Date('2027-03-26T00:00:00Z');
  const shifts = await wfm.myShifts({ tenantId, userId: agentA });
  now = new Date('2027-01-01T00:00:00Z');
  // 22:00–07:00 both nights on the wall clock; the second night is one hour shorter
  assert.deepEqual(
    shifts.map((shift) => [shift.startUtc, shift.endUtc]),
    [
      ['2027-03-26T22:00:00.000Z', '2027-03-27T07:00:00.000Z'],
      ['2027-03-27T22:00:00.000Z', '2027-03-28T06:00:00.000Z'],
    ],
  );
});

test('tenant isolation: another tenant sees and changes nothing', async () => {
  const mine = await tenant();
  const other = await tenant();
  const { site: hq, day, ruleSet } = await site(mine.admin);
  const schedule = await wfm.createSchedule(mine.admin, {
    siteId: hq.id,
    name: 'Week',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  const draft = await wfm.setAssignments(mine.admin, schedule.id, {
    changes: [{ userId: mine.agentA, dateLocal: '2027-01-04', templateId: day.id }],
  });
  await wfm.publish(mine.admin, schedule.id, { expectedVersion: draft.version });

  assert.deepEqual(await wfm.listSites(other.admin), []);
  assert.deepEqual(await wfm.listLaborRuleSets(other.admin), []);
  assert.deepEqual(await wfm.listShiftTemplates(other.admin, hq.id), []);
  assert.deepEqual(await wfm.listSchedules(other.admin), []);
  assert.equal(await code(wfm.getSchedule(other.admin, schedule.id)), 'SCHEDULE_NOT_FOUND');
  assert.equal(
    await code(wfm.publish(other.admin, schedule.id, { expectedVersion: 2 })),
    'SCHEDULE_NOT_FOUND',
  );
  assert.equal(
    await code(wfm.updateSite(other.admin, hq.id, { name: 'Mine', expectedVersion: 1 })),
    'SITE_NOT_FOUND',
  );
  assert.equal(
    await code(
      wfm.createSite(other.admin, {
        name: 'Theirs',
        timezone: 'Asia/Bangkok',
        laborRuleSetId: ruleSet.id,
      }),
    ),
    'LABOR_RULE_SET_NOT_FOUND:laborRuleSetId',
  );
  assert.equal(
    await code(
      wfm.createSchedule(other.admin, {
        siteId: hq.id,
        name: 'X',
        periodStart: '2027-03-01',
        periodEnd: '2027-03-07',
      }),
    ),
    'SITE_NOT_FOUND:siteId',
  );
  // the same user id under another tenant context reads nothing
  assert.deepEqual(await wfm.myShifts({ tenantId: other.tenantId, userId: mine.agentA }), []);
  // without a tenant context the application role reads nothing: the policy fails closed
  await assert.rejects(application.wfmShiftInstance.count());
  await assert.rejects(application.site.count());
  // and it may not delete planning metadata even inside its own tenant
  await assert.rejects(
    application.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SELECT set_config('app.tenant_id', $1, true)", mine.tenantId);
      await tx.$executeRawUnsafe('DELETE FROM wfm_schedules');
    }),
    /permission denied/,
  );
});
