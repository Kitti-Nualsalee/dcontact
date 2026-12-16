import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { WfmForecasting } from './wfm-forecasts.js';
import { WfmIntraday } from './wfm-intraday.js';
import { WfmPlanningGroups } from './wfm-planning-groups.js';
import { WfmError, WfmScheduling, type WfmActor } from './wfm-scheduling.js';

/** #1278 today against the forecast on a real database through the application role */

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

const DAY = '2027-01-04'; // a Monday
let now = new Date();
const clock = () => now;
const at = (local: string) => new Date(`${DAY}T${local}:00+07:00`);
const wfm = new WfmScheduling(application, clock);
const groups = new WfmPlanningGroups(application, clock);
const forecasting = new WfmForecasting(application, clock);
const intraday = new WfmIntraday(application, clock);

async function code(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof WfmError) return error.field ? `${error.code}:${error.field}` : error.code;
    throw error;
  }
  return 'OK';
}

async function setup() {
  now = new Date('2027-01-03T05:00:00Z');
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `id-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  const care = randomUUID();
  const sales = randomUUID();
  const third = randomUUID();
  await owner.team.createMany({
    data: [
      { id: care, tenantId, name: 'Care' },
      { id: sales, tenantId, name: 'Sales' },
      { id: third, tenantId, name: 'Third' },
    ],
  });
  const user = async (
    displayName: string,
    role: 'ADMIN' | 'SUPERVISOR' | 'AGENT',
    teamId: string | null = null,
  ): Promise<WfmActor> => {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role,
        displayName,
        email: `${id}@test.invalid`,
        passwordHash: 'unused',
      },
    });
    return { tenantId, userId: id };
  };
  const admin = await user('Admin', 'ADMIN');
  const supervisor = await user('Care lead', 'SUPERVISOR', care);
  const outsider = await user('Elsewhere', 'SUPERVISOR', third);
  const mine = await user('Anong', 'AGENT', care);
  const other = await user('Boon', 'AGENT', sales);
  const queueId = randomUUID();
  await owner.queue.create({
    data: {
      id: queueId,
      tenantId,
      name: 'Care',
      channels: ['VOICE', 'FACEBOOK'],
      slaThresholdSec: 20,
    },
  });
  const site = await wfm.createSite(admin, { name: 'HQ', timezone: 'Asia/Bangkok' });
  const group = await groups.create(admin, { siteId: site.id, name: 'Care', color: '#336699' });
  await groups.setQueues(admin, group.id, { queueIds: [queueId] });
  for (const person of [mine, other])
    await groups.addMember(admin, group.id, {
      userId: person.userId,
      role: 'PRIMARY',
      startDate: '2027-01-01',
    });
  return { tenantId, admin, supervisor, outsider, mine, other, queueId, site, group };
}

/** 8 calls of 180 s at 09:00, 11:00 and 13:00, in use from Monday */
async function forecast(admin: WfmActor, groupId: string) {
  const rows = ['2026-12-21', '2026-12-28'].flatMap((date) =>
    ['09:00', '11:00', '13:00'].map((time) => `${date} ${time},VOICE,8,8,0,180`),
  );
  await forecasting.importHistory(
    admin,
    groupId,
    Buffer.from(['interval_start,channel,offered,handled,abandoned,aht_sec', ...rows].join('\n')),
  );
  const created = await forecasting.create(admin, {
    groupId,
    name: 'January',
    startDate: DAY,
    weeks: 1,
    channels: ['VOICE'],
  });
  await forecasting.setStatus(admin, created.forecast.id, {
    expectedVersion: created.forecast.version,
    status: 'IN_USE',
  });
  return created;
}

async function shifts(admin: WfmActor, siteId: string, people: readonly WfmActor[]) {
  const template = await wfm.createShiftTemplate(admin, {
    siteId,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 540,
    segments: [{ activity: 'LUNCH', offsetMin: 240, durationMin: 60 }],
  });
  const schedule = await wfm.createSchedule(admin, {
    siteId,
    name: 'Week',
    periodStart: DAY,
    periodEnd: '2027-01-10',
  });
  const draft = await wfm.setAssignments(admin, schedule.id, {
    changes: people.map((person) => ({
      userId: person.userId,
      dateLocal: DAY,
      templateId: template.id,
    })),
  });
  await wfm.publish(admin, schedule.id, { expectedVersion: draft.version });
}

async function calls(
  tenantId: string,
  queueId: string,
  local: string,
  count: number,
  channel: 'VOICE' | 'FACEBOOK' = 'VOICE',
) {
  const queuedAt = at(local);
  await owner.interaction.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      tenantId,
      queueId,
      channel,
      direction: 'INBOUND' as const,
      state: 'COMPLETED' as const,
      queuedAt,
      // three in four inside the threshold of 20 seconds
      answeredAt: new Date(queuedAt.getTime() + (index % 4 === 0 ? 60_000 : 5000)),
      endedAt: new Date(queuedAt.getTime() + (index % 4 === 0 ? 60_000 : 5000) + 180_000),
    })),
  });
}

async function state(
  actor: WfmActor,
  from: string,
  to: string | null,
  value: 'AVAILABLE' | 'BREAK',
) {
  await owner.agentStateLog.create({
    data: {
      tenantId: actor.tenantId,
      userId: actor.userId,
      state: value,
      startedAt: at(from),
      endedAt: to ? at(to) : null,
    },
  });
}

test('today: what arrived behind now, the rest at its pace ahead, people from states and published shifts', async () => {
  const { tenantId, admin, mine, other, queueId, site, group } = await setup();
  await forecast(admin, group.id);
  await shifts(admin, site.id, [mine, other]);
  await calls(tenantId, queueId, '09:01', 12);
  await calls(tenantId, queueId, '09:40', 2, 'FACEBOOK');
  // Anong worked from 09:00 with a break of ten minutes; Boon came at 09:20
  await state(mine, '09:00', '09:30', 'AVAILABLE');
  await state(mine, '09:30', '09:40', 'BREAK');
  await state(mine, '09:40', null, 'AVAILABLE');
  await state(other, '09:20', '10:01', 'AVAILABLE');
  await state(other, '10:01', null, 'BREAK');
  now = at('10:03');
  await forecasting.rollupTenant(tenantId);
  now = at('10:17');
  const view = await intraday.today(admin, { groupId: group.id });

  assert.equal(view.dateLocal, DAY);
  // rolled up at 10:03: 10:00–10:15 has ended since and is not a zero
  assert.equal(view.measuredThrough, at('10:00').toISOString());
  assert.deepEqual(
    [view.members, view.withShift, view.onFloorNow, view.staffing.length],
    [2, 2, 1, 96],
  );
  assert.deepEqual(view.channelsWithoutForecast, ['FACEBOOK']);
  const voice = view.channels[0]!;
  assert.deepEqual(
    [voice.channel, voice.actual, voice.forecastSoFar, voice.actualAhtSec, voice.forecastAhtSec],
    ['VOICE', 12, 8, 180, 180],
  );
  assert.equal(voice.actualSlPct, 75);
  assert.equal(voice.forecastDay, 24);
  // 12 arrived + 16 ahead × (12 + 10) / (8 + 10)
  assert.equal(voice.expectedDay, 31.56);
  const volume = (local: string) =>
    voice.intervals.find((slot) => slot.intervalStart === at(local).toISOString())!;
  assert.deepEqual(
    [volume('09:00').forecast, volume('09:00').actual, volume('09:00').reforecast],
    [8, 12, null],
  );
  assert.equal(volume('09:15').actual, 0);
  assert.equal(volume('10:00').actual, null);
  assert.deepEqual([volume('11:00').actual, volume('11:00').reforecast], [null, 9.78]);

  const people = (local: string) =>
    view.staffing.find((slot) => slot.intervalStart === at(local).toISOString())!;
  // 12 calls need more than the 8 of the forecast; only Anong was there
  const nine = people('09:00');
  assert.equal(nine.phase, 'PAST');
  assert.equal(nine.onFloor, 1);
  assert.ok(nine.required > nine.requiredForecast);
  assert.equal(nine.net, 1 - nine.required);
  // Boon's ten minutes of 09:15–09:30 are 67% of it; Anong's five of 09:30–09:45 are not enough
  assert.deepEqual([people('09:15').onFloor, people('09:30').onFloor], [2, 1]);
  assert.deepEqual([people('10:15').phase, people('10:15').onFloor], ['NOW', 1]);
  assert.deepEqual(
    [people('11:00').phase, people('11:00').planned, people('11:00').onFloor],
    ['AHEAD', 2, null],
  );
  assert.ok(people('11:00').projectedSlPct !== null);
  assert.equal(people('10:30').projectedSlPct, null);
  // everybody is at lunch at 13:00: the longest shortage, with the lunches that could move
  assert.equal(people('13:00').planned, 0);
  const lunch = view.gaps[0]!;
  assert.deepEqual(
    [lunch.kind, lunch.startUtc, lunch.endUtc, lunch.net],
    ['SHORT', at('13:00').toISOString(), at('13:15').toISOString(), -people('13:00').required],
  );
  assert.deepEqual(
    lunch.away.map((item) => [item.userName, item.activity, item.startUtc]),
    [
      ['Anong', 'LUNCH', at('13:00').toISOString()],
      ['Boon', 'LUNCH', at('13:00').toISOString()],
    ],
  );
  assert.equal(lunch.awayElsewhere, 0);
});

test('approved time off takes a person off the plan and out of the advice', async () => {
  const { tenantId, admin, mine, other, site, group } = await setup();
  await forecast(admin, group.id);
  await shifts(admin, site.id, [mine, other]);
  await owner.wfmTimeOffRequest.create({
    data: {
      id: randomUUID(),
      tenantId,
      userId: other.userId,
      typeCode: 'VACATION',
      startDate: new Date(`${DAY}T00:00:00Z`),
      endDate: new Date(`${DAY}T00:00:00Z`),
      status: 'APPROVED',
      decidedByUserId: admin.userId,
      decidedAt: now,
    },
  });
  now = at('08:00');
  const view = await intraday.today(admin, { groupId: group.id });
  const eleven = view.staffing.find((slot) => slot.intervalStart === at('11:00').toISOString())!;
  assert.equal(eleven.planned, 1);
  assert.deepEqual(
    view.gaps
      .find((gap) => gap.startUtc === at('13:00').toISOString())!
      .away.map((item) => item.userName),
    ['Anong'],
  );
  // never rolled up: nothing is measured and nothing is scaled
  assert.equal(view.measuredThrough, null);
  assert.equal(view.channels[0]!.expectedDay, 24);
});

test('who sees it: a Supervisor a group with their people and only their names; nobody else', async () => {
  const { admin, supervisor, outsider, mine, other, site, group } = await setup();
  await forecast(admin, group.id);
  await shifts(admin, site.id, [mine, other]);
  now = at('08:00');
  const entry = { id: group.id, name: 'Care', timezone: 'Asia/Bangkok' };
  assert.deepEqual(await intraday.groups(admin), [entry]);
  assert.deepEqual(await intraday.groups(supervisor), [entry]);
  assert.deepEqual(await intraday.groups(outsider), []);
  assert.deepEqual(await intraday.groups({ ...mine, roles: ['wfm_planner'] }), [entry]);
  const view = await intraday.today(supervisor, { groupId: group.id });
  const lunch = view.gaps.find((gap) => gap.startUtc === at('13:00').toISOString())!;
  assert.deepEqual([lunch.away.map((item) => item.userName), lunch.awayElsewhere], [['Anong'], 1]);
  assert.equal(
    await code(intraday.today(outsider, { groupId: group.id })),
    'PLANNING_GROUP_NOT_FOUND:groupId',
  );
  assert.equal(await code(intraday.today(mine, { groupId: group.id })), 'FORBIDDEN');
  assert.equal(await code(intraday.groups(mine)), 'FORBIDDEN');
  const stranger = await setup();
  assert.equal(
    await code(intraday.today(stranger.admin, { groupId: group.id })),
    'PLANNING_GROUP_NOT_FOUND:groupId',
  );
});

test('without a forecast in use there is nothing to compare; changed queues wait for the next rollup', async () => {
  const { tenantId, admin, queueId, group } = await setup();
  await calls(tenantId, queueId, '09:01', 3);
  now = at('10:03');
  await forecasting.rollupTenant(tenantId);
  const view = await intraday.today(admin, { groupId: group.id });
  assert.deepEqual([view.channels, view.staffing, view.gaps, view.forecasts], [[], [], [], []]);
  assert.deepEqual(view.channelsWithoutForecast, ['VOICE']);
  assert.equal(view.measuredThrough, at('10:00').toISOString());
  // a second round moves the mark, not only the first one
  now = at('10:20');
  await forecasting.rollupTenant(tenantId);
  assert.equal(
    (await intraday.today(admin, { groupId: group.id })).measuredThrough,
    at('10:15').toISOString(),
  );
  await groups.setQueues(admin, group.id, { queueIds: [queueId] });
  assert.equal((await intraday.today(admin, { groupId: group.id })).measuredThrough, null);
});

test('a state left open since an earlier day counts from midnight, a closed one from yesterday still counts', async () => {
  const { tenantId, admin, mine, other, queueId, group } = await setup();
  await forecast(admin, group.id);
  await calls(tenantId, queueId, '00:01', 1);
  const log = (userId: string, startedAt: string, endedAt: string | null) =>
    owner.agentStateLog.create({
      data: {
        tenantId,
        userId,
        state: 'AVAILABLE',
        startedAt: new Date(startedAt),
        endedAt: endedAt ? new Date(endedAt) : null,
      },
    });
  await log(mine.userId, '2026-11-01T09:00:00+07:00', null);
  await log(other.userId, '2027-01-03T22:00:00+07:00', `${DAY}T00:30:00+07:00`);
  now = at('01:05');
  await forecasting.rollupTenant(tenantId);
  const view = await intraday.today(admin, { groupId: group.id });
  assert.deepEqual(
    view.staffing.slice(0, 4).map((slot) => slot.onFloor),
    [2, 2, 1, 1],
  );
  assert.equal(view.onFloorNow, 1);
});

test('states written the way the product writes them: rows nobody closes do not keep people working', async () => {
  const { tenantId, admin, mine, other, queueId, group } = await setup();
  await forecast(admin, group.id);
  await calls(tenantId, queueId, '00:01', 1);
  const log = (userId: string, startedAt: string, value: 'AVAILABLE' | 'BUSY' | 'OFFLINE') =>
    owner.agentStateLog.create({
      data: { tenantId, userId, state: value, startedAt: new Date(startedAt) },
    });
  // signed in and out for days, offline since last night
  await log(mine.userId, '2027-01-02T09:00:00+07:00', 'AVAILABLE');
  await log(mine.userId, '2027-01-02T18:00:00+07:00', 'OFFLINE');
  await log(mine.userId, '2027-01-03T09:00:00+07:00', 'AVAILABLE');
  await log(mine.userId, '2027-01-03T18:00:00+07:00', 'OFFLINE');
  // worked past midnight, left at 00:30
  await log(other.userId, '2027-01-03T22:00:00+07:00', 'AVAILABLE');
  await log(other.userId, `${DAY}T00:10:00+07:00`, 'BUSY');
  await log(other.userId, `${DAY}T00:30:00+07:00`, 'OFFLINE');
  now = at('01:05');
  await forecasting.rollupTenant(tenantId);
  const view = await intraday.today(admin, { groupId: group.id });
  assert.deepEqual(
    view.staffing.slice(0, 4).map((slot) => slot.onFloor),
    [1, 1, 0, 0],
  );
  assert.equal(view.onFloorNow, 0);
});

test('a queue that joins the group during a backfill round is not marked as rolled up', async () => {
  const { tenantId, queueId, group } = await setup();
  const late = randomUUID();
  await owner.queue.create({ data: { id: late, tenantId, name: 'Late', channels: ['VOICE'] } });
  const slow = new WfmForecasting(application, clock);
  const internals = slow as unknown as { rollupWindow(...args: unknown[]): Promise<number> };
  const real = internals.rollupWindow.bind(slow);
  let joined = false;
  internals.rollupWindow = async (...args) => {
    if (!joined) {
      joined = true;
      await owner.wfmPlanningGroupQueue.create({
        data: { tenantId, groupId: group.id, queueId: late },
      });
    }
    return real(...args);
  };
  const marks = async () =>
    Object.fromEntries(
      (await owner.wfmPlanningGroupQueue.findMany({ where: { tenantId } })).map((row) => [
        row.queueId,
        row.rolledUpAt !== null,
      ]),
    );
  await slow.rollupTenant(tenantId);
  assert.deepEqual(await marks(), { [queueId]: true, [late]: false });
  await slow.rollupTenant(tenantId);
  assert.deepEqual(await marks(), { [queueId]: true, [late]: true });
});
