import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { WfmAdherence } from './wfm-adherence.js';
import { WfmPlanningGroups } from './wfm-planning-groups.js';
import { WfmRta } from './wfm-rta.js';
import { WFM_PLANNER_ROLE, WfmError, WfmScheduling, type WfmActor } from './wfm-scheduling.js';

/** #1202 planning groups and the live board against a real database through the application role (RLS on). */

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

// Monday 4 January 2027, 11:00 Bangkok: two hours into the day shift
let now = new Date('2027-01-04T04:00:00Z');
const clock = () => now;
const wfm = new WfmScheduling(application, () => new Date('2027-01-01T00:00:00Z'));
const groups = new WfmPlanningGroups(application, clock);
const rta = new WfmRta(application, clock);
const adherence = new WfmAdherence(application, clock);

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
    data: { id: tenantId, name: 'Demo', slug: `rta-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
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
  const queueA = randomUUID();
  const queueB = randomUUID();
  await owner.queue.createMany({
    data: [
      { id: queueA, tenantId, name: 'Billing', channels: ['VOICE'] },
      { id: queueB, tenantId, name: 'Sales', channels: ['VOICE'] },
    ],
  });
  const people = {
    tenantId,
    admin: await user(tenantId, 'ADMIN', null),
    supervisor: await user(tenantId, 'SUPERVISOR', care),
    otherSupervisor: await user(tenantId, 'SUPERVISOR', sales),
    agent: await user(tenantId, 'AGENT', care),
    stranger: await user(tenantId, 'AGENT', sales),
    care,
    sales,
    queueA,
    queueB,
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
    ],
  });
  await wfm.publish(people.admin, schedule.id, { expectedVersion: draft.version });
  return { ...people, site, schedule };
}

/** state logs in Bangkok wall clock on 4 January; an open `to` means still running */
async function states(
  tenantId: string,
  userId: string,
  spans: [string, string | null, string, string?][],
) {
  for (const [from, to, state, reasonCode] of spans)
    await owner.agentStateLog.create({
      data: {
        tenantId,
        userId,
        state: state as 'AVAILABLE',
        reasonCode: reasonCode ?? null,
        startedAt: new Date(`2027-01-04T${from}:00+07:00`),
        endedAt: to ? new Date(`2027-01-04T${to}:00+07:00`) : null,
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

test('planning groups: queues belong to one group, one PRIMARY membership at a time, hours per weekday', async () => {
  const people = await planned();
  const group = await groups.create(people.admin, {
    siteId: people.site.id,
    name: 'Billing',
    color: '#0f766e',
    defaultShrinkagePct: 30,
    chatConcurrency: 2,
  });
  assert.equal(group.version, 1);
  await groups.setQueues(people.admin, group.id, { queueIds: [people.queueA, people.queueB] });
  const other = await groups.create(people.admin, {
    siteId: people.site.id,
    name: 'Sales',
    color: '#8b5cf6',
  });
  assert.equal(
    await code(groups.setQueues(people.admin, other.id, { queueIds: [people.queueB] })),
    'QUEUE_IN_OTHER_GROUP:queueIds.0',
  );
  assert.equal(
    await code(groups.setQueues(people.admin, other.id, { queueIds: [randomUUID()] })),
    'QUEUE_NOT_FOUND:queueIds.0',
  );
  // moving a queue: take it out of the first group, then it is free
  await groups.setQueues(people.admin, group.id, { queueIds: [people.queueA] });
  await groups.setQueues(people.admin, other.id, { queueIds: [people.queueB] });

  const member = await groups.addMember(people.admin, group.id, {
    userId: people.agent.userId,
    role: 'PRIMARY',
    startDate: '2027-01-01',
  });
  assert.equal(
    await code(
      groups.addMember(people.admin, other.id, {
        userId: people.agent.userId,
        role: 'PRIMARY',
        startDate: '2027-01-03',
      }),
    ),
    'PRIMARY_GROUP_OVERLAP:startDate',
  );
  // a secondary membership elsewhere is fine
  await groups.addMember(people.admin, other.id, {
    userId: people.agent.userId,
    role: 'SECONDARY',
    startDate: '2027-01-03',
  });
  // ending the primary one frees the agent from that date on
  await groups.endMember(people.admin, group.id, member.id, { endDate: '2027-01-31' });
  await groups.addMember(people.admin, other.id, {
    userId: people.agent.userId,
    role: 'PRIMARY',
    startDate: '2027-02-01',
  });

  await groups.setHours(people.admin, group.id, {
    hours: [
      { weekday: 1, openLocal: '08:00', closeLocal: '20:00' },
      { weekday: 6, openLocal: '00:00', closeLocal: '24:00' },
    ],
  });
  assert.equal(
    await code(
      groups.setHours(people.admin, group.id, {
        hours: [{ weekday: 1, openLocal: '20:00', closeLocal: '08:00' }],
      }),
    ),
    'INVALID_INPUT:hours.0.closeLocal',
  );

  const listed = await groups.list(people.supervisor);
  const billing = listed.find((item) => item.id === group.id)!;
  assert.deepEqual(billing.queueIds, [people.queueA]);
  assert.equal(billing.memberCount, 1);
  assert.equal(billing.hours.length, 2);
  assert.equal(billing.siteName, 'HQ');
  // roles for configuring are enforced at the API as in W1 (`GatewayRoles('admin')`); the name is unique per tenant
  assert.equal(
    await code(
      groups.create(people.admin, { siteId: people.site.id, name: 'Billing', color: '#000000' }),
    ),
    'NAME_TAKEN:name',
  );
});

test('the board reads the latest state: rows nobody closes neither linger nor keep people signed in', async () => {
  const people = await planned();
  // every row is open, as the product writes them
  await states(people.tenantId, people.agent.userId, [
    ['08:30', null, 'OFFLINE'],
    ['09:00', null, 'AVAILABLE'],
    ['10:00', null, 'BUSY'],
    ['10:05', null, 'AVAILABLE'],
    ['10:30', null, 'BREAK', 'COFFEE'],
  ]);
  // no shift today and signed out again: not on the board
  await states(people.tenantId, people.otherSupervisor.userId, [
    ['09:00', null, 'AVAILABLE'],
    ['09:30', null, 'OFFLINE'],
  ]);
  // no shift today but signed in: on the board
  await states(people.tenantId, people.supervisor.userId, [
    ['09:00', null, 'OFFLINE'],
    ['09:30', null, 'AVAILABLE'],
  ]);
  // signed in, on a cooldown break whose end is already written: still on the board
  const cooling = await user(people.tenantId, 'AGENT', people.care);
  await states(people.tenantId, cooling.userId, [['10:59', '11:01', 'BREAK']]);
  await rta.tickTenant(people.tenantId);
  const board = await rta.board(people.admin, {});
  assert.deepEqual(
    board.rows.map((row) => row.userId).sort(),
    [people.agent.userId, people.stranger.userId, people.supervisor.userId, cooling.userId].sort(),
  );
  const agent = board.rows.find((row) => row.userId === people.agent.userId)!;
  assert.equal(agent.state, 'BREAK');
  assert.equal(agent.stateSince, new Date('2027-01-04T10:30:00+07:00').toISOString());
  assert.equal(agent.adherentSecToday, 90 * 60);
  const timeline = await rta.timeline(people.admin, people.agent.userId);
  assert.deepEqual(
    timeline.states.map((item) => [item.state, item.endUtc && item.endUtc.slice(11, 16)]),
    [
      ['OFFLINE', '02:00'],
      ['AVAILABLE', '03:00'],
      ['BUSY', '03:05'],
      ['AVAILABLE', '03:30'],
      ['BREAK', null],
    ],
  );
});

test("only a tenant reason reaches the board, by its name: the log's own notes stay out", async () => {
  const people = await planned();
  const callId = randomUUID();
  const log = (time: string, state: 'AVAILABLE' | 'BUSY' | 'BREAK', patch: object) =>
    owner.agentStateLog.create({
      data: {
        tenantId: people.tenantId,
        userId: people.agent.userId,
        state,
        startedAt: new Date(`2027-01-04T${time}:00+07:00`),
        ...patch,
      },
    });
  const shown = async () => {
    await rta.tickTenant(people.tenantId);
    const row = (await rta.board(people.admin, {})).rows.find(
      (item) => item.userId === people.agent.userId,
    )!;
    return [row.state, row.reasonCode, row.reasonLabel];
  };
  await log('09:00', 'AVAILABLE', { reason: 'agent_self_available' });
  await log('10:00', 'BUSY', { reason: callId });
  assert.deepEqual(await shown(), ['BUSY', null, null]);
  await log('10:10', 'BREAK', { reason: 'voice_device_lost' });
  assert.deepEqual(await shown(), ['BREAK', null, null]);
  await log('10:20', 'BREAK', { reason: 'agent_self_not_ready', reasonCode: 'COACHING' });
  // switched off since: a state that carries it keeps its name
  await owner.$executeRaw`UPDATE tenant_not_ready_reasons SET is_active = false, label_en = 'Coaching talk'
    WHERE tenant_id = ${people.tenantId}::uuid AND code = 'COACHING'`;
  const [state, reasonCode, label] = await shown();
  assert.deepEqual(
    [state, reasonCode, (label as { en: string }).en],
    ['BREAK', 'COACHING', 'Coaching talk'],
  );
  const timeline = await rta.timeline(people.admin, people.agent.userId);
  assert.deepEqual(
    timeline.states.map((item) => [item.state, item.reasonCode, item.reasonLabel?.en ?? null]),
    [
      ['AVAILABLE', null, null],
      ['BUSY', null, null],
      ['BREAK', null, null],
      ['BREAK', 'COACHING', 'Coaching talk'],
    ],
  );
});

test('the board: late and on break where work is planned show as out; an excused stretch does not', async () => {
  const people = await planned();
  // the agent signed in at 09:00 and went for coffee at 10:30, still on it at 11:00
  await states(people.tenantId, people.agent.userId, [
    ['09:00', '10:30', 'AVAILABLE'],
    ['10:30', null, 'BREAK', 'COFFEE'],
  ]);
  // the stranger never signed in
  const first = await rta.tickTenant(people.tenantId);
  assert.equal(first.rows, 2);
  // 30 minutes out ≥ alertSec 600: one alert each
  assert.equal(first.alerts, 2);

  const board = await rta.board(people.admin, {});
  assert.equal(board.summary.total, 2);
  assert.equal(board.summary.outOfAdherence, 2);
  assert.equal(board.summary.openAlerts, 2);
  assert.equal(board.computedAt, now.toISOString());
  const agent = board.rows.find((row) => row.userId === people.agent.userId)!;
  assert.equal(agent.state, 'BREAK');
  assert.equal(agent.reasonCode, 'COFFEE');
  assert.equal(agent.scheduledActivity, 'WORK');
  assert.equal(agent.outSince, new Date('2027-01-04T10:30:00+07:00').toISOString());
  assert.equal(agent.outSec, 30 * 60);
  assert.equal(agent.scheduledSecToday, 2 * 3600);
  assert.equal(agent.adherentSecToday, 90 * 60);
  assert.equal(agent.adherencePctToday, 75);
  const stranger = board.rows.find((row) => row.userId === people.stranger.userId)!;
  assert.equal(stranger.state, null);
  assert.equal(stranger.outSince, new Date('2027-01-04T09:00:00+07:00').toISOString());
  // the longest out comes first
  assert.equal(board.rows[0]!.userId, people.stranger.userId);

  // ticking again raises nothing new for the same stretch
  const second = await rta.tickTenant(people.tenantId);
  assert.equal(second.alerts, 0);

  // a Supervisor sees their team's alert and may acknowledge it; not the other team's
  const mine = await rta.alerts(people.supervisor, {});
  assert.deepEqual(
    mine.map((item) => item.userId),
    [people.agent.userId],
  );
  const acknowledged = await rta.acknowledgeAlert(people.supervisor, mine[0]!.id);
  assert.equal(acknowledged.acknowledgedByUserId, people.supervisor.userId);
  const theirs = await rta.alerts(people.otherSupervisor, {});
  assert.equal(
    await code(rta.acknowledgeAlert(people.supervisor, theirs[0]!.id)),
    'AGENT_NOT_FOUND:userId',
  );
  assert.equal((await rta.alerts(people.supervisor, {})).length, 0);
  assert.equal((await rta.alerts(people.supervisor, { open: 'false' })).length, 1);

  // the Supervisor excuses the coffee break by hand (an outage, say); on the next tick the agent is in adherence
  const excused = await rta.createException(people.supervisor, {
    userId: people.agent.userId,
    startUtc: '2027-01-04T10:30:00+07:00',
    endUtc: '2027-01-04T11:30:00+07:00',
    reason: 'Network outage',
  });
  assert.equal(excused.status, 'EXCUSED');
  assert.equal(excused.source, 'MANUAL');
  // nobody excuses themselves, and a stretch recorded by hand cannot be reopened (it would vanish next round)
  assert.equal(
    await code(
      rta.createException(people.supervisor, {
        userId: people.supervisor.userId,
        startUtc: '2027-01-04T10:30:00+07:00',
        endUtc: '2027-01-04T11:00:00+07:00',
        reason: 'x',
      }),
    ),
    'SELF_DECISION',
  );
  assert.equal(
    await code(rta.decideException(people.admin, excused.id, { status: 'OPEN' })),
    'INVALID_INPUT:status',
  );
  await rta.tickTenant(people.tenantId);
  const after = await rta.board(people.supervisor, {});
  assert.equal(after.summary.total, 1);
  const again = after.rows[0]!;
  assert.equal(again.inAdherence, true);
  assert.equal(again.scheduledSecToday, 90 * 60);
  // outside any shift: refused
  assert.equal(
    await code(
      rta.createException(people.supervisor, {
        userId: people.agent.userId,
        startUtc: '2027-01-04T05:00:00+07:00',
        endUtc: '2027-01-04T06:00:00+07:00',
        reason: 'x',
      }),
    ),
    'EXCEPTION_OUTSIDE_SHIFT:startUtc',
  );

  // the timeline of the day shows the shift, the states and the exception
  const timeline = await rta.timeline(people.supervisor, people.agent.userId);
  assert.equal(timeline.dateLocal, '2027-01-04');
  assert.equal(timeline.shifts.length, 1);
  assert.equal(timeline.shifts[0]!.segments[0]!.activity, 'LUNCH');
  assert.equal(timeline.states.length, 2);
  assert.equal(timeline.exceptions.length, 1);
  assert.equal(timeline.timezone, 'Asia/Bangkok');
});

test('who sees the board: Supervisor their team, Admin and planner everyone, nobody else', async () => {
  const people = await planned();
  await rta.tickTenant(people.tenantId);
  const who = async (actor: WfmActor, query = {}) =>
    (await rta.board(actor, query)).rows.map((row) => row.userId).sort();
  assert.deepEqual(await who(people.supervisor), [people.agent.userId]);
  assert.deepEqual(await who(people.otherSupervisor), [people.stranger.userId]);
  assert.deepEqual(await who(people.admin), [people.agent.userId, people.stranger.userId].sort());
  // a planner is an agent-level user carrying the realm role
  const planner = { ...(await user(people.tenantId, 'AGENT', null)), roles: [WFM_PLANNER_ROLE] };
  assert.deepEqual(await who(planner), [people.agent.userId, people.stranger.userId].sort());
  assert.deepEqual(await who(planner, { teamId: people.sales }), [people.stranger.userId]);
  assert.equal(await code(rta.board(people.agent, {})), 'FORBIDDEN');
  // a Supervisor asking for another team still only sees their own
  assert.deepEqual(await who(people.supervisor, { teamId: people.sales }), []);
  assert.equal(
    await code(rta.timeline(people.supervisor, people.stranger.userId)),
    'AGENT_NOT_FOUND:userId',
  );
  // filtering by group: only members of the group today
  const group = await groups.create(people.admin, {
    siteId: people.site.id,
    name: 'G',
    color: '#000000',
  });
  await groups.addMember(people.admin, group.id, {
    userId: people.stranger.userId,
    role: 'PRIMARY',
  });
  assert.deepEqual(await who(people.admin, { groupId: group.id }), [people.stranger.userId]);
});

test('a computed exception keeps its decision on the next round and an excused one leaves the numbers', async () => {
  const people = await planned();
  // 20 minutes late, then work to the end of the shift
  await states(people.tenantId, people.agent.userId, [
    ['09:20', '13:00', 'AVAILABLE'],
    ['13:00', '14:00', 'BREAK', 'LUNCH'],
    ['14:00', '18:00', 'BUSY'],
  ]);
  const before = now;
  now = new Date('2027-01-05T06:00:00Z');
  try {
    await adherence.computeTenant(people.tenantId);
    const open = await rta.exceptions(people.supervisor, { from: '2027-01-04', to: '2027-01-04' });
    assert.equal(open.length, 1);
    assert.equal(open[0]!.status, 'OPEN');
    assert.equal(open[0]!.source, 'COMPUTED');
    // the agent cannot decide their own; the Supervisor excuses it
    assert.equal(
      await code(rta.decideException(people.agent, open[0]!.id, { status: 'EXCUSED' })),
      'FORBIDDEN',
    );
    const decided = await rta.decideException(people.supervisor, open[0]!.id, {
      status: 'EXCUSED',
      reason: 'Train strike',
    });
    assert.equal(decided.decidedByUserId, people.supervisor.userId);
    // the next round keeps the row and its decision, and the late minutes no longer count against the day
    await adherence.computeTenant(people.tenantId);
    const still = await rta.exceptions(people.admin, {
      from: '2027-01-04',
      to: '2027-01-04',
      status: 'EXCUSED',
    });
    assert.equal(still.length, 1);
    assert.equal(still[0]!.id, open[0]!.id);
    assert.equal(still[0]!.reason, 'Train strike');
    const [day] = await adherence.myDays(people.agent);
    assert.equal(day!.scheduledSec, 9 * 3600 - 17 * 60);
    assert.equal(day!.adherentSec, day!.scheduledSec);
    assert.equal(day!.exceptions[0]!.status, 'EXCUSED');
    // confirming instead keeps it as a real miss on the next round
    await rta.decideException(people.supervisor, open[0]!.id, { status: 'CONFIRMED' });
    await adherence.computeTenant(people.tenantId);
    const [confirmed] = await adherence.myDays(people.agent);
    assert.equal(confirmed!.adherentSec, 9 * 3600 - 17 * 60);
    assert.equal(confirmed!.exceptions[0]!.status, 'CONFIRMED');
    // the settings carry the board thresholds
    const settings = await adherence.saveSettings(people.admin, {
      graceSec: 180,
      exceptionMinSec: 300,
      alertSec: 300,
      goodPct: 95,
      fairPct: 85,
      dailyTargetPct: 92,
      reasonMap: [],
      expectedVersion: null,
    });
    assert.equal(settings.alertSec, 300);
    // a W2 client that sends only the grace fields keeps the stored board settings
    const kept = await adherence.saveSettings(people.admin, {
      graceSec: 120,
      exceptionMinSec: 300,
      reasonMap: [],
      expectedVersion: settings.version,
    });
    assert.deepEqual(
      [kept.graceSec, kept.alertSec, kept.goodPct, kept.fairPct],
      [120, 300, 95, 85],
    );
    assert.equal(
      await code(
        adherence.saveSettings(people.admin, {
          graceSec: 180,
          exceptionMinSec: 300,
          goodPct: 80,
          fairPct: 85,
          reasonMap: [],
          expectedVersion: kept.version,
        }),
      ),
      'INVALID_INPUT:fairPct',
    );
  } finally {
    now = before;
  }
});
