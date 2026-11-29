import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { WfmError, WfmScheduling, type WfmActor } from './wfm-scheduling.js';
import { WfmTimeOff } from './wfm-time-off.js';

/** #1080 time off against a real database through the application role (RLS on). */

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

const clock = () => new Date('2027-01-01T00:00:00Z');
const timeOff = new WfmTimeOff(application, clock);
const wfm = new WfmScheduling(application, clock);

async function user(
  tenantId: string,
  role: 'ADMIN' | 'AGENT' | 'SUPERVISOR',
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
  return { tenantId, userId: id } satisfies WfmActor;
}

async function tenant() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `off-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  const care = randomUUID();
  const sales = randomUUID();
  await owner.team.createMany({
    data: [
      { id: care, tenantId, name: 'Care' },
      { id: sales, tenantId, name: 'Sales' },
    ],
  });
  return {
    tenantId,
    admin: await user(tenantId, 'ADMIN', null),
    supervisor: await user(tenantId, 'SUPERVISOR', care),
    otherSupervisor: await user(tenantId, 'SUPERVISOR', sales),
    agent: await user(tenantId, 'AGENT', care),
    mate: await user(tenantId, 'AGENT', care),
  };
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

test('an agent asks, overlapping requests are refused, and the request can be taken back', async () => {
  const { agent, admin } = await tenant();
  const first = await timeOff.request(agent, {
    typeCode: 'ANNUAL',
    startDate: '2027-01-05',
    endDate: '2027-01-06',
    note: 'Family trip',
  });
  assert.deepEqual([first.status, first.version, first.note], ['PENDING', 1, 'Family trip']);
  assert.equal(
    await code(
      timeOff.request(agent, {
        typeCode: 'SICK',
        startDate: '2027-01-06',
        endDate: '2027-01-06',
        startLocal: '09:00',
        endLocal: '12:00',
      }),
    ),
    'TIME_OFF_OVERLAP:startDate',
  );
  assert.equal(
    await code(
      timeOff.request(agent, { typeCode: 'NAP', startDate: '2027-01-08', endDate: '2027-01-08' }),
    ),
    'TIME_OFF_TYPE_NOT_FOUND:typeCode',
  );
  // an admin plans, it does not ask for time off in round one
  assert.equal(
    await code(
      timeOff.request(admin, {
        typeCode: 'ANNUAL',
        startDate: '2027-01-08',
        endDate: '2027-01-08',
      }),
    ),
    'FORBIDDEN',
  );
  // the clock reads 1 January 2027: 30 days back is fine, earlier is refused
  await timeOff.request(agent, {
    typeCode: 'SICK',
    startDate: '2026-12-02',
    endDate: '2026-12-02',
  });
  assert.equal(
    await code(
      timeOff.request(agent, { typeCode: 'SICK', startDate: '2026-11-25', endDate: '2026-11-25' }),
    ),
    'TIME_OFF_TOO_FAR_BACK:startDate',
  );
  assert.equal(
    await code(timeOff.cancel(agent, first.id, { expectedVersion: 2 })),
    'VERSION_CONFLICT',
  );
  const cancelled = await timeOff.cancel(agent, first.id, { expectedVersion: 1 });
  assert.equal(cancelled.status, 'CANCELLED');
  // a cancelled request no longer blocks the same days
  await timeOff.request(agent, {
    typeCode: 'SICK',
    startDate: '2027-01-06',
    endDate: '2027-01-06',
  });
  assert.deepEqual(
    (await timeOff.myRequests(agent)).map((item) => [item.startDate, item.status]),
    [
      ['2027-01-06', 'PENDING'],
      ['2027-01-05', 'CANCELLED'],
      ['2026-12-02', 'PENDING'],
    ],
  );
});

test('a tenant type can be added and switched off; built-in types cannot be redefined', async () => {
  const { admin, agent } = await tenant();
  assert.equal(
    await code(timeOff.createType(admin, { code: 'SICK', name: 'Sick', isPaid: true })),
    'CODE_TAKEN:code',
  );
  await timeOff.createType(admin, { code: 'STUDY', name: 'Study leave', isPaid: false });
  assert.equal((await timeOff.listTypes(agent)).length, 5);
  await timeOff.setTypeActive(admin, 'STUDY', { isActive: false });
  assert.equal(
    await code(
      timeOff.request(agent, { typeCode: 'STUDY', startDate: '2027-01-08', endDate: '2027-01-08' }),
    ),
    'TIME_OFF_TYPE_INACTIVE:typeCode',
  );
});

test('the team Supervisor or an Admin decides; nobody else, and never their own', async () => {
  const people = await tenant();
  const pending = await timeOff.request(people.agent, {
    typeCode: 'ANNUAL',
    startDate: '2027-01-05',
    endDate: '2027-01-05',
  });
  const own = await timeOff.request(people.supervisor, {
    typeCode: 'ANNUAL',
    startDate: '2027-01-07',
    endDate: '2027-01-07',
  });
  // the Supervisor sees their team but not their own request; the other team's Supervisor sees nothing
  assert.deepEqual(
    (await timeOff.listForDecision(people.supervisor)).map((item) => item.id),
    [pending.id],
  );
  assert.deepEqual(await timeOff.listForDecision(people.otherSupervisor), []);
  assert.equal(await code(timeOff.listForDecision(people.agent)), 'FORBIDDEN');
  assert.equal(
    await code(
      timeOff.decide(people.otherSupervisor, pending.id, 'APPROVED', { expectedVersion: 1 }),
    ),
    'TIME_OFF_NOT_FOUND',
  );
  assert.equal(
    await code(timeOff.decide(people.supervisor, own.id, 'APPROVED', { expectedVersion: 1 })),
    'SELF_DECISION',
  );
  const approved = await timeOff.decide(people.supervisor, pending.id, 'APPROVED', {
    expectedVersion: 1,
    note: 'Enjoy',
  });
  assert.deepEqual([approved.status, approved.decisionNote], ['APPROVED', 'Enjoy']);
  assert.ok(approved.decidedByName);
  assert.equal(
    await code(timeOff.decide(people.admin, pending.id, 'REJECTED', { expectedVersion: 2 })),
    'TIME_OFF_NOT_OPEN',
  );
  // the Admin decides the Supervisor's own request
  const all = await timeOff.listForDecision(people.admin, 'ALL');
  assert.deepEqual(all.map((item) => item.id).sort(), [pending.id, own.id].sort());
  const rejected = await timeOff.decide(people.admin, own.id, 'REJECTED', { expectedVersion: 1 });
  assert.equal(rejected.status, 'REJECTED');
  // the requester can take back an approved request; who approved it stays on record
  const taken = await timeOff.cancel(people.agent, pending.id, { expectedVersion: 2 });
  assert.deepEqual([taken.status, taken.decidedAt !== null], ['CANCELLED', true]);
  // a Supervisor moved out of the team loses the team at once
  await owner.user.update({ where: { id: people.supervisor.userId }, data: { teamId: null } });
  assert.equal(await code(timeOff.listForDecision(people.supervisor)), 'FORBIDDEN');
});

test('approved time off blocks publishing a shift on it and marks a published shift', async () => {
  const people = await tenant();
  const site = await wfm.createSite(people.admin, { name: 'HQ', timezone: 'Asia/Bangkok' });
  const day = await wfm.createShiftTemplate(people.admin, {
    siteId: site.id,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 540,
  });
  const schedule = await wfm.createSchedule(people.admin, {
    siteId: site.id,
    name: 'Week',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  const draft = await wfm.setAssignments(people.admin, schedule.id, {
    changes: [
      { userId: people.agent.userId, dateLocal: '2027-01-04', templateId: day.id },
      { userId: people.agent.userId, dateLocal: '2027-01-05', templateId: day.id },
    ],
  });
  await wfm.publish(people.admin, schedule.id, { expectedVersion: draft.version });

  // an afternoon off on the 5th, asked after the schedule was published
  const asked = await timeOff.request(people.agent, {
    typeCode: 'PERSONAL',
    startDate: '2027-01-05',
    endDate: '2027-01-05',
    startLocal: '13:00',
    endLocal: '17:00',
  });
  const [item] = await timeOff.listForDecision(people.supervisor);
  assert.deepEqual(item!.impact.publishedShifts, [
    { dateLocal: '2027-01-05', siteName: 'HQ', templateCode: 'D1' },
  ]);
  // pending time off does not touch the schedule yet
  assert.deepEqual((await wfm.getSchedule(people.admin, schedule.id)).violations, []);
  await timeOff.decide(people.supervisor, asked.id, 'APPROVED', { expectedVersion: 1 });

  const detail = await wfm.getSchedule(people.admin, schedule.id);
  assert.deepEqual(
    detail.violations.map((violation) => [violation.code, violation.dateLocal]),
    [['ON_TIME_OFF', '2027-01-05']],
  );
  assert.deepEqual(
    detail.timeOff.map((off) => [off.userId, off.startLocal, off.endLocal]),
    [[people.agent.userId, '13:00', '17:00']],
  );
  assert.equal(
    await code(wfm.publish(people.admin, schedule.id, { expectedVersion: detail.version })),
    'SCHEDULE_HAS_VIOLATIONS',
  );
  // the agent sees which published shift is on their time off
  assert.deepEqual(
    (await wfm.myShifts(people.agent)).map((shift) => [shift.dateLocal, shift.onTimeOff]),
    [
      ['2027-01-04', false],
      ['2027-01-05', true],
    ],
  );
  // another team member asking the same day shows one colleague already off
  const mateAsk = await timeOff.request(people.mate, {
    typeCode: 'ANNUAL',
    startDate: '2027-01-05',
    endDate: '2027-01-05',
  });
  const mateItem = (await timeOff.listForDecision(people.supervisor)).find(
    (entry) => entry.id === mateAsk.id,
  );
  assert.equal(mateItem!.impact.teamAlsoOff, 1);

  // the planner clears the day and can publish again
  const fixed = await wfm.setAssignments(people.admin, schedule.id, {
    changes: [{ userId: people.agent.userId, dateLocal: '2027-01-05', templateId: null }],
  });
  assert.deepEqual(fixed.violations, []);
  await wfm.publish(people.admin, schedule.id, { expectedVersion: fixed.version });
});

test('tenant isolation: another tenant never sees or decides a request', async () => {
  const mine = await tenant();
  const other = await tenant();
  const asked = await timeOff.request(mine.agent, {
    typeCode: 'ANNUAL',
    startDate: '2027-01-05',
    endDate: '2027-01-05',
  });
  assert.deepEqual(await timeOff.listForDecision(other.admin, 'ALL'), []);
  assert.equal(
    await code(timeOff.decide(other.admin, asked.id, 'APPROVED', { expectedVersion: 1 })),
    'TIME_OFF_NOT_FOUND',
  );
  assert.equal(
    await code(timeOff.cancel(other.agent, asked.id, { expectedVersion: 1 })),
    'TIME_OFF_NOT_FOUND',
  );
  await assert.rejects(
    application.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SELECT set_config('app.tenant_id', $1, true)", mine.tenantId);
      await tx.$executeRawUnsafe('DELETE FROM wfm_time_off_requests');
    }),
    /permission denied/,
  );
});
