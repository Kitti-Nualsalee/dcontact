import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { WfmAdherence } from './wfm-adherence.js';
import { WfmError, WfmScheduling, type WfmActor } from './wfm-scheduling.js';

/** #1080 daily adherence against a real database through the application role (RLS on). */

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

// the day after the planned Monday, so its shift has ended
const now = new Date('2027-01-05T06:00:00Z');
const wfm = new WfmScheduling(application, () => new Date('2027-01-01T00:00:00Z'));
const adherence = new WfmAdherence(application, () => now);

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

async function planned() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `adh-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  // the tenant's Not Ready reasons that the state logs below refer to (a new tenant may already have some)
  await owner.$executeRaw`INSERT INTO tenant_not_ready_reasons(tenant_id, code, label_th, label_en, position)
    VALUES (${tenantId}::uuid, 'LUNCH', 'Lunch', 'Lunch', 100), (${tenantId}::uuid, 'COFFEE', 'Coffee', 'Coffee', 101)
    ON CONFLICT (tenant_id, code) DO NOTHING`;
  const care = randomUUID();
  const sales = randomUUID();
  await owner.team.createMany({
    data: [
      { id: care, tenantId, name: 'Care' },
      { id: sales, tenantId, name: 'Sales' },
    ],
  });
  const people = {
    tenantId,
    admin: await user(tenantId, 'ADMIN', null),
    supervisor: await user(tenantId, 'SUPERVISOR', care),
    otherSupervisor: await user(tenantId, 'SUPERVISOR', sales),
    agent: await user(tenantId, 'AGENT', care),
    stranger: await user(tenantId, 'AGENT', sales),
  };
  const site = await wfm.createSite(people.admin, { name: 'HQ', timezone: 'Asia/Bangkok' });
  const day = await wfm.createShiftTemplate(people.admin, {
    siteId: site.id,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 540,
    segments: [{ activity: 'LUNCH', offsetMin: 240, durationMin: 60 }],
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
      { userId: people.stranger.userId, dateLocal: '2027-01-04', templateId: day.id },
      // tomorrow's shift has not ended yet: not computed
      { userId: people.agent.userId, dateLocal: '2027-01-05', templateId: day.id },
    ],
  });
  await wfm.publish(people.admin, schedule.id, { expectedVersion: draft.version });
  return { ...people, site };
}

/** state logs in Bangkok wall clock on 4 January (UTC+7) */
async function states(
  tenantId: string,
  userId: string,
  spans: [string, string, string, string?][],
) {
  for (const [from, to, state, reasonCode] of spans)
    await owner.agentStateLog.create({
      data: {
        tenantId,
        userId,
        state: state as 'AVAILABLE',
        reasonCode: reasonCode ?? null,
        startedAt: new Date(`2027-01-04T${from}:00+07:00`),
        endedAt: new Date(`2027-01-04T${to}:00+07:00`),
      },
    });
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

test('a finished day is computed from state logs, with exceptions; computing again replaces it', async () => {
  const people = await planned();
  // 20 minutes late, lunch on time but 30 minutes long, then work until the end
  await states(people.tenantId, people.agent.userId, [
    ['09:20', '13:00', 'AVAILABLE'],
    ['13:00', '14:30', 'BREAK', 'LUNCH'],
    ['14:30', '18:00', 'BUSY'],
  ]);
  assert.equal(await adherence.computeTenant(people.tenantId), 2);
  const [mine] = await adherence.myDays(people.agent);
  assert.equal(mine!.dateLocal, '2027-01-04');
  assert.equal(mine!.scheduledSec, 9 * 3600);
  // missed: 20 min late − 3 min grace, 30 min long lunch − 3 min grace = 44 min
  assert.equal(mine!.adherentSec, 9 * 3600 - 44 * 60);
  assert.equal(mine!.adherencePct, 91.9);
  assert.deepEqual(
    mine!.exceptions.map((item) => [item.expectedActivity, item.actualState]),
    [
      ['WORK', null],
      ['WORK', 'BREAK'],
    ],
  );
  // a late state log for the morning changes the result on the next round
  await owner.agentStateLog.create({
    data: {
      tenantId: people.tenantId,
      userId: people.agent.userId,
      state: 'AVAILABLE',
      startedAt: new Date('2027-01-04T09:00:00+07:00'),
      endedAt: new Date('2027-01-04T09:20:00+07:00'),
    },
  });
  await adherence.computeTenant(people.tenantId);
  const [again] = await adherence.myDays(people.agent);
  assert.equal(again!.adherentSec, 9 * 3600 - 27 * 60);
  assert.equal(again!.exceptions.length, 1);
});

test('a day computed from rows nobody closes: each state ends when the next one starts', async () => {
  const people = await planned();
  const log = (time: string, state: 'OFFLINE' | 'AVAILABLE' | 'BREAK', reasonCode?: string) =>
    owner.agentStateLog.create({
      data: {
        tenantId: people.tenantId,
        userId: people.agent.userId,
        state,
        reasonCode: reasonCode ?? null,
        startedAt: new Date(`${time}:00+07:00`),
      },
    });
  // the day before must not count for this one
  await log('2027-01-03T09:00', 'AVAILABLE');
  await log('2027-01-03T18:00', 'OFFLINE');
  await log('2027-01-04T09:20', 'AVAILABLE');
  await log('2027-01-04T13:00', 'BREAK', 'LUNCH');
  await log('2027-01-04T14:30', 'AVAILABLE');
  await log('2027-01-04T18:00', 'OFFLINE');
  await adherence.computeTenant(people.tenantId);
  const [mine] = await adherence.myDays(people.agent);
  // 20 min late − 3 min grace, 30 min long lunch − 3 min grace
  assert.equal(mine!.adherentSec, 9 * 3600 - 44 * 60);
  assert.deepEqual(
    mine!.exceptions.map((item) => item.actualState),
    ['OFFLINE', 'BREAK'],
  );
});

test('who sees whose days: the team Supervisor their team, an Admin everyone, nobody else', async () => {
  const people = await planned();
  await adherence.computeTenant(people.tenantId);
  const range = { from: '2027-01-01', to: '2027-01-07' };
  const names = (days: { userId: string }[]) => days.map((day) => day.userId).sort();
  assert.deepEqual(names(await adherence.teamDays(people.supervisor, range)), [
    people.agent.userId,
  ]);
  assert.deepEqual(names(await adherence.teamDays(people.otherSupervisor, range)), [
    people.stranger.userId,
  ]);
  assert.deepEqual(
    names(await adherence.teamDays(people.admin, range)),
    [people.agent.userId, people.stranger.userId].sort(),
  );
  assert.equal(await code(adherence.teamDays(people.agent, range)), 'FORBIDDEN');
  assert.equal(
    await code(adherence.teamDays(people.admin, { from: '2027-01-01', to: '2027-03-01' })),
    'INVALID_INPUT:from',
  );
  // nobody signed in at all: 0% but a row exists so the gap is visible
  const stranger = (await adherence.teamDays(people.admin, range)).find(
    (day) => day.userId === people.stranger.userId,
  );
  assert.deepEqual([stranger!.adherencePct, stranger!.conformancePct], [0, 0]);
});

test('settings: grace and the reason map change the next computation', async () => {
  const people = await planned();
  await states(people.tenantId, people.agent.userId, [
    ['09:00', '13:00', 'AVAILABLE'],
    ['13:00', '14:00', 'BREAK', 'COFFEE'],
    ['14:00', '18:00', 'AVAILABLE'],
  ]);
  await adherence.computeTenant(people.tenantId);
  assert.equal((await adherence.myDays(people.agent))[0]!.adherencePct, 100);
  assert.equal(
    await code(
      adherence.saveSettings(people.admin, {
        expectedVersion: null,
        graceSec: 0,
        exceptionMinSec: 300,
        reasonMap: [{ reasonCode: 'COFFEE', activityCode: 'WORK' }],
      }),
    ),
    'INVALID_INPUT:reasonMap.0.activityCode',
  );
  const saved = await adherence.saveSettings(people.admin, {
    expectedVersion: null,
    graceSec: 0,
    exceptionMinSec: 300,
    reasonMap: [{ reasonCode: 'COFFEE', activityCode: 'BREAK' }],
  });
  assert.deepEqual([saved.version, saved.graceSec, saved.reasonMap.length], [1, 0, 1]);
  assert.equal(
    await code(adherence.saveSettings(people.admin, { ...saved, expectedVersion: null })),
    'VERSION_CONFLICT',
  );
  // a coffee break now counts only as BREAK, not as the planned LUNCH
  await adherence.computeTenant(people.tenantId);
  assert.equal((await adherence.myDays(people.agent))[0]!.adherencePct, 88.9);
});

test('tenant isolation: rows and settings of one tenant are invisible to another', async () => {
  const mine = await planned();
  const other = await planned();
  await adherence.computeTenant(mine.tenantId);
  assert.deepEqual(
    await adherence.myDays({ tenantId: other.tenantId, userId: mine.agent.userId }),
    [],
  );
  assert.deepEqual(
    await adherence.teamDays(other.admin, { from: '2027-01-01', to: '2027-01-07' }),
    [],
  );
  // computing every tenant writes each tenant's rows under its own context
  const all = await adherence.computeAll();
  assert.ok(all.tenants >= 2);
  assert.equal(
    (await adherence.teamDays(other.admin, { from: '2027-01-01', to: '2027-01-07' })).length,
    2,
  );
});

test('approved time off is a gap, and a shift taken away later drops its day', async () => {
  const people = await planned();
  // the agent was off sick the whole of 4 January, approved after the schedule was published
  const asked = await owner.wfmTimeOffRequest.create({
    data: {
      id: randomUUID(),
      tenantId: people.tenantId,
      userId: people.agent.userId,
      typeCode: 'SICK',
      startDate: new Date('2027-01-04T00:00:00Z'),
      endDate: new Date('2027-01-04T00:00:00Z'),
      status: 'APPROVED',
      decidedAt: new Date('2027-01-03T00:00:00Z'),
      decidedByUserId: people.supervisor.userId,
    },
  });
  await adherence.computeTenant(people.tenantId);
  const [sick] = await adherence.myDays(people.agent);
  assert.deepEqual([sick!.scheduledSec, sick!.adherencePct, sick!.exceptions.length], [0, null, 0]);
  await owner.wfmTimeOffRequest.update({
    where: { id: asked.id },
    data: { status: 'CANCELLED', cancelledAt: new Date() },
  });

  // the planner removes the shift and publishes again: the computed day goes away
  await adherence.computeTenant(people.tenantId);
  assert.equal((await adherence.myDays(people.agent)).length, 1);
  const [schedule] = await wfm.listSchedules(people.admin);
  const cleared = await wfm.setAssignments(people.admin, schedule!.id, {
    changes: [{ userId: people.agent.userId, dateLocal: '2027-01-04', templateId: null }],
  });
  await wfm.publish(people.admin, schedule!.id, { expectedVersion: cleared.version });
  await adherence.computeTenant(people.tenantId);
  assert.deepEqual(await adherence.myDays(people.agent), []);
});

test('one tenant failing does not stop the others', async () => {
  const people = await planned();
  const broken = new WfmAdherence(application, () => now);
  const events: Record<string, unknown>[] = [];
  const original = broken.computeTenant.bind(broken);
  broken.computeTenant = async (tenantId: string) => {
    if (tenantId === people.tenantId)
      throw Object.assign(new Error('simulated'), { code: 'P2028' });
    return original(tenantId);
  };
  const result = await broken.computeAll((event) => events.push(event));
  assert.ok(result.failed >= 1);
  assert.ok(result.tenants > result.failed);
  assert.deepEqual(
    events.find((event) => event.tenantId === people.tenantId),
    {
      event: 'wfm.adherence.tenant_failed',
      tenantId: people.tenantId,
      error: 'Error',
      code: 'P2028',
    },
  );
});
