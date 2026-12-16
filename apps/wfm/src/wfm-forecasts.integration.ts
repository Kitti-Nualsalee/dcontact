import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { queueOutcome } from './wfm-forecast-rules.js';
import { WfmForecasting } from './wfm-forecasts.js';
import { WfmPlanningGroups } from './wfm-planning-groups.js';
import { WfmError, WfmScheduling, type WfmActor } from './wfm-scheduling.js';

/** #1222 rollup, history imports, special days and forecasts against a real database through the application role */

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

// Sunday 3 January 2027, 12:00 Bangkok: the forecast starts tomorrow
let now = new Date('2027-01-03T05:00:00Z');
const clock = () => now;
const wfm = new WfmScheduling(application, clock);
const groups = new WfmPlanningGroups(application, clock);
const forecasting = new WfmForecasting(application, clock);

/** the error code of a call; validation may throw before the promise exists, so the call is wrapped */
async function code(work: Promise<unknown> | (() => Promise<unknown>)): Promise<string> {
  try {
    await (typeof work === 'function' ? work() : work);
  } catch (error) {
    if (error instanceof WfmError) return error.field ? `${error.code}:${error.field}` : error.code;
    throw error;
  }
  return 'OK';
}

async function setup() {
  const tenantId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Demo', slug: `fc-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  const adminId = randomUUID();
  await owner.user.create({
    data: {
      id: adminId,
      tenantId,
      role: 'ADMIN',
      displayName: 'Admin',
      email: `${adminId}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  const admin: WfmActor = { tenantId, userId: adminId };
  const queueId = randomUUID();
  const otherQueue = randomUUID();
  await owner.queue.createMany({
    data: [
      { id: queueId, tenantId, name: 'Care', channels: ['VOICE', 'FACEBOOK'], slaThresholdSec: 20 },
      { id: otherQueue, tenantId, name: 'Elsewhere', channels: ['VOICE'] },
    ],
  });
  const site = await wfm.createSite(admin, { name: 'HQ', timezone: 'Asia/Bangkok' });
  const group = await groups.create(admin, {
    siteId: site.id,
    name: 'Care',
    color: '#336699',
    defaultShrinkagePct: 20,
    chatConcurrency: 2,
  });
  await groups.setQueues(admin, group.id, { queueIds: [queueId] });
  return { tenantId, admin, queueId, otherQueue, group };
}

/** an inbound interaction queued at a Bangkok wall clock */
async function interaction(
  tenantId: string,
  queueId: string,
  queued: string,
  answeredAfterSec: number | null,
  talkSec: number,
  channel: 'VOICE' | 'FACEBOOK' = 'VOICE',
) {
  const queuedAt = new Date(`${queued}+07:00`);
  const answeredAt =
    answeredAfterSec === null ? null : new Date(queuedAt.getTime() + answeredAfterSec * 1000);
  return owner.interaction.create({
    data: {
      tenantId,
      queueId,
      channel,
      direction: 'INBOUND',
      state: answeredAt ? 'COMPLETED' : 'ABANDONED',
      queuedAt,
      answeredAt,
      endedAt: answeredAt
        ? new Date(answeredAt.getTime() + talkSec * 1000)
        : new Date(queuedAt.getTime() + 60_000),
    },
  });
}

test('rollup: the group queues work lands per 15 minutes with SL and AHT; other queues stay out', async () => {
  const { tenantId, queueId, otherQueue, group, admin } = await setup();
  await interaction(tenantId, queueId, '2026-12-28T09:01:00', 10, 200);
  await interaction(tenantId, queueId, '2026-12-28T09:14:00', 40, 400);
  await interaction(tenantId, queueId, '2026-12-28T09:05:00', null, 0);
  // a completed LINE chat needs a wrap-up result (trigger); a Facebook one does not
  await interaction(tenantId, queueId, '2026-12-28T09:20:00', 5, 100, 'FACEBOOK');
  await interaction(tenantId, otherQueue, '2026-12-28T09:02:00', 5, 100);
  const result = await forecasting.rollupTenant(tenantId);
  assert.equal(result.groups, 1);
  assert.equal(result.rows, 2);
  const stats = await forecasting.listIntervalStats(admin, {
    groupId: group.id,
    from: '2026-12-28',
    to: '2026-12-28',
  });
  assert.deepEqual(
    stats.items.map((row) => [
      row.channel,
      row.intervalStart,
      row.offered,
      row.handled,
      row.abandoned,
      row.answeredInSl,
      row.ahtSec,
      row.source,
    ]),
    [
      ['VOICE', '2026-12-28T02:00:00.000Z', 3, 2, 1, 1, 300, 'ACTUAL'],
      ['FACEBOOK', '2026-12-28T02:15:00.000Z', 1, 1, 0, 1, 100, 'ACTUAL'],
    ],
  );
  // a second round finds the same and changes nothing
  await forecasting.rollupTenant(tenantId);
  const again = await forecasting.listIntervalStats(admin, {
    groupId: group.id,
    from: '2026-12-28',
    to: '2026-12-28',
  });
  assert.equal(again.items.length, 2);
});

/** the managed part of a call: why it ended, or the queue it moved from */
async function managedCall(
  tenantId: string,
  call: { id: string; queuedAt: Date },
  values: { reason?: string; movedFrom?: string },
) {
  await owner.$executeRaw`
    INSERT INTO voice_managed_calls (tenant_id, interaction_id, telephony_node_id, call_uuid, first_queue_entered_at,
      preanswer_deadline, terminal_reason, overflow_from_queue_id)
    SELECT ${tenantId}::uuid, ${call.id}::uuid, 'fs-wfm', ${randomUUID()}, stamp, stamp + interval '60 seconds',
      ${values.reason ?? null}, ${values.movedFrom ?? null}::uuid
    FROM (SELECT ${call.queuedAt}::timestamptz AS stamp) entered`;
}

const VOICE_DAY = { from: '2026-12-28', to: '2026-12-28' };

test('rollup: a call refused by a closed queue is neither offered nor abandoned', async () => {
  const { tenantId, queueId, group, admin } = await setup();
  const closed = await interaction(tenantId, queueId, '2026-12-28T09:01:00', null, 0);
  await managedCall(tenantId, closed, { reason: 'QUEUE_CLOSED' });
  const gaveUp = await interaction(tenantId, queueId, '2026-12-28T09:02:00', null, 0);
  await managedCall(tenantId, gaveUp, { reason: 'PREANSWER_DEADLINE_EXCEEDED' });
  await forecasting.rollupTenant(tenantId);
  const stats = await forecasting.listIntervalStats(admin, { groupId: group.id, ...VOICE_DAY });
  assert.deepEqual(
    stats.items.map((row) => [row.offered, row.abandoned]),
    [[1, 1]],
  );
});

test('rollup: a call sent to a queue is work of that queue, one handed to another Agent is not', async () => {
  const { tenantId, queueId, group, admin } = await setup();
  const first = await interaction(tenantId, queueId, '2026-12-28T08:40:00', 10, 100);
  await managedCall(tenantId, first, { reason: 'TRANSFERRED' });
  const { agentId } = await owner.interaction.findUniqueOrThrow({ where: { id: first.id } });
  for (const [at, kind] of [
    ['2026-12-28T09:01:00', 'QUEUE'],
    ['2026-12-28T09:02:00', 'CONSULT'],
  ] as const) {
    const next = await interaction(tenantId, queueId, at, 5, 100);
    await managedCall(tenantId, next, {});
    await owner.$transaction(async (tx) => {
      // only the result matters here, not the steps the database enforces for the runtime
      await tx.$executeRaw`SET LOCAL session_replication_role = 'replica'`;
      await tx.$executeRaw`INSERT INTO voice_transfers (tenant_id, id, from_interaction_id, kind, requested_by_agent_id,
          target_queue_id, target_agent_id, status, customer_held_at, ended_at, new_interaction_id)
        VALUES (${tenantId}::uuid, gen_random_uuid(), ${first.id}::uuid, ${kind}, ${agentId ?? randomUUID()}::uuid,
          ${kind === 'QUEUE' ? queueId : null}::uuid, ${kind === 'CONSULT' ? randomUUID() : null}::uuid, 'COMPLETED',
          clock_timestamp(), clock_timestamp(), ${next.id}::uuid)`;
    });
  }
  await forecasting.rollupTenant(tenantId);
  const stats = await forecasting.listIntervalStats(admin, { groupId: group.id, ...VOICE_DAY });
  assert.deepEqual(
    stats.items.map((row) => [row.offered, row.handled]),
    [
      [1, 1],
      [1, 1],
    ],
  );
});

test('rollup: a call that moves after its interval was counted is counted once, where it waits now', async () => {
  const { tenantId, queueId, otherQueue, group, admin } = await setup();
  await groups.setQueues(admin, group.id, { queueIds: [queueId, otherQueue] });
  const call = await interaction(tenantId, queueId, '2026-12-28T09:14:50', 30, 100);
  // a call the closed queue refused does not keep the old interval alive
  const closed = await interaction(tenantId, queueId, '2026-12-28T09:03:00', null, 0);
  await managedCall(tenantId, closed, { reason: 'QUEUE_CLOSED' });
  // an interval of its own work keeps its row
  await interaction(tenantId, queueId, '2026-12-28T08:01:00', 10, 100);
  await forecasting.rollupTenant(tenantId);
  const moved = { id: call.id, queuedAt: new Date('2026-12-28T09:15:10+07:00') };
  await owner.interaction.update({
    where: { id: call.id },
    data: { queueId: otherQueue, queuedAt: moved.queuedAt },
  });
  await managedCall(tenantId, moved, { movedFrom: queueId });
  await forecasting.rollupTenant(tenantId);
  const stats = await forecasting.listIntervalStats(admin, { groupId: group.id, ...VOICE_DAY });
  assert.deepEqual(
    stats.items.map((row) => [row.intervalStart, row.offered, row.handled, row.answeredInSl]),
    [
      ['2026-12-28T01:00:00.000Z', 1, 1, 1],
      ['2026-12-28T02:00:00.000Z', 0, 0, 0],
      ['2026-12-28T02:15:00.000Z', 1, 1, 1],
    ],
  );
});

test('rollup: a queue added later is backfilled over 13 weeks, not only the re-read window', async () => {
  const { tenantId, queueId, otherQueue, group, admin } = await setup();
  await interaction(tenantId, queueId, '2026-12-28T09:01:00', 10, 200);
  await forecasting.rollupTenant(tenantId);
  // the other queue had work six weeks ago; it joins the group now
  await interaction(tenantId, otherQueue, '2026-11-23T10:00:00', 5, 100);
  await groups.setQueues(admin, group.id, { queueIds: [queueId, otherQueue] });
  await forecasting.rollupTenant(tenantId);
  const stats = await forecasting.listIntervalStats(admin, {
    groupId: group.id,
    from: '2026-11-23',
    to: '2026-11-23',
  });
  assert.deepEqual(
    stats.items.map((row) => [row.intervalStart, row.offered]),
    [['2026-11-23T03:00:00.000Z', 1]],
  );
});

test('history import: good rows land, bad rows are reported, measured intervals win', async () => {
  const { tenantId, queueId, group, admin } = await setup();
  await interaction(tenantId, queueId, '2026-12-28T09:01:00', 10, 200);
  await forecasting.rollupTenant(tenantId);
  const csv = [
    'interval_start,channel,offered,handled,abandoned,aht_sec',
    '2026-12-28 09:00,VOICE,99,99,0,999',
    '2026-12-21 09:00,VOICE,20,18,2,240',
    '2026-12-21 09:07,VOICE,1,1,0,1',
  ].join('\n');
  const imported = await forecasting.importHistory(admin, group.id, Buffer.from(csv));
  assert.equal(imported.status, 'COMPLETED');
  assert.deepEqual(
    [imported.rowCount, imported.acceptedCount, imported.skippedCount, imported.errorCount],
    [3, 1, 1, 1],
  );
  assert.deepEqual(imported.errors, [
    { line: 4, field: 'interval_start', code: 'NOT_ON_INTERVAL' },
  ]);
  const stats = await forecasting.listIntervalStats(admin, {
    groupId: group.id,
    from: '2026-12-21',
    to: '2026-12-28',
  });
  assert.deepEqual(
    stats.items.map((row) => [row.intervalStart, row.offered, row.source]),
    [
      ['2026-12-21T02:00:00.000Z', 20, 'IMPORT'],
      ['2026-12-28T02:00:00.000Z', 1, 'ACTUAL'],
    ],
  );
  assert.equal(
    await code(forecasting.importHistory(admin, group.id, Buffer.from('channel,offered\n'))),
    'HISTORY_FILE_INVALID:interval_start',
  );
  // the rejected file is on record too
  const imports = await forecasting.listImports(admin, group.id);
  assert.deepEqual(
    imports.map((item) => [item.status, item.errors]),
    [
      ['REJECTED', [{ line: 1, field: 'interval_start', code: 'INVALID' }]],
      ['COMPLETED', [{ line: 4, field: 'interval_start', code: 'NOT_ON_INTERVAL' }]],
    ],
  );
});

test('forecast: built from history, staffed, edited, bulk edited, reset and archived', async () => {
  const { tenantId, group, admin } = await setup();
  // two Mondays of history at 09:00: 20 then 40 calls of 180 s
  await forecasting.importHistory(
    admin,
    group.id,
    Buffer.from(
      [
        'interval_start,channel,offered,handled,abandoned,aht_sec',
        '2026-12-21 09:00,VOICE,20,20,0,180',
        '2026-12-28 09:00,VOICE,40,40,0,180',
      ].join('\n'),
    ),
  );
  const profile = await forecasting.createProfile(admin, {
    name: 'Standard',
    slTargetPct: 80,
    maxOccupancyPct: 100,
  });
  const created = await forecasting.create(admin, {
    groupId: group.id,
    name: 'January',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
    profileId: profile.id,
  });
  assert.equal(created.forecast.status, 'READY');
  assert.equal(created.forecast.historyDays, 2);
  assert.equal(created.forecast.historyWeeksUsed, 2);
  // shrinkage from the group (no value in the profile body → profile default 30)
  assert.equal(created.forecast.shrinkagePct, 30);
  assert.equal(created.intervals.length, 7 * 96);
  const nine = (detail: typeof created) =>
    detail.intervals.find((slot) => slot.intervalStart === '2027-01-04T02:00:00.000Z')!;
  const nineStaff = (detail: typeof created) =>
    detail.requirements.find((row) => row.intervalStart === '2027-01-04T02:00:00.000Z')!;
  // weights 2 (12-28) and 1 (12-21): (80 + 20) / 3 = 33.33 calls
  assert.equal(nine(created).volume, 33.33);
  assert.equal(nine(created).ahtSec, 180);
  assert.equal(nine(created).minuteLocal, 540);
  assert.ok(nineStaff(created).onFloor > 0);
  assert.equal(nineStaff(created).scheduled, Math.ceil(nineStaff(created).onFloor / 0.7 - 1e-9));

  // a typed interval becomes MANUAL and its staffing follows
  const edited = await forecasting.editIntervals(admin, created.forecast.id, {
    expectedVersion: created.forecast.version,
    changes: [
      { channel: 'VOICE', intervalStart: '2027-01-04T02:00:00.000Z', volume: 50, ahtSec: 180 },
    ],
  });
  assert.equal(nine(edited).source, 'MANUAL');
  assert.equal(nine(edited).modelVolume, 33.33);
  assert.equal(nineStaff(edited).onFloor, 14);
  assert.equal(
    await code(
      forecasting.editIntervals(admin, created.forecast.id, {
        expectedVersion: created.forecast.version,
        changes: [{ channel: 'VOICE', intervalStart: '2027-01-04T02:00:00.000Z', volume: 1 }],
      }),
    ),
    'VERSION_CONFLICT',
  );

  // a rerun keeps the typed value
  const rerun = await forecasting.rerun(admin, created.forecast.id, {
    expectedVersion: edited.forecast.version,
  });
  assert.equal(nine(rerun).volume, 50);
  assert.equal(nine(rerun).source, 'MANUAL');

  // +10% on Monday mornings 08:00–12:00
  const scaled = await forecasting.bulkEdit(admin, created.forecast.id, {
    expectedVersion: rerun.forecast.version,
    kind: 'SCALE',
    volumePct: 10,
    selection: {
      fromDate: '2027-01-04',
      toDate: '2027-01-04',
      fromLocal: '08:00',
      toLocal: '12:00',
    },
  });
  assert.equal(scaled.changed, 16);
  assert.equal(nine(scaled).volume, 55);

  // a limit the server does not know is refused, not read as the whole day
  assert.equal(
    await code(
      forecasting.bulkEdit(admin, created.forecast.id, {
        expectedVersion: scaled.forecast.version,
        kind: 'RESET',
        selection: { fromDate: '2027-01-04', toDate: '2027-01-04', fromMinute: 480 },
      }),
    ),
    'INVALID_INPUT:selection',
  );

  // reset the morning back to the model
  const reset = await forecasting.bulkEdit(admin, created.forecast.id, {
    expectedVersion: scaled.forecast.version,
    kind: 'RESET',
    selection: {
      fromDate: '2027-01-04',
      toDate: '2027-01-04',
      fromLocal: '08:00',
      toLocal: '12:00',
    },
  });
  assert.equal(nine(reset).volume, 33.33);
  assert.equal(nine(reset).source, 'MODEL');

  // targets change → staffing recomputed from the same intervals
  const stricter = await forecasting.update(admin, created.forecast.id, {
    expectedVersion: reset.forecast.version,
    slTargetPct: 95,
  });
  assert.ok(nineStaff(stricter).onFloor > nineStaff(reset).onFloor);

  const inUse = await forecasting.setStatus(admin, created.forecast.id, {
    expectedVersion: stricter.forecast.version,
    status: 'IN_USE',
  });
  assert.equal(inUse.status, 'IN_USE');
  const archived = await forecasting.setStatus(admin, created.forecast.id, {
    expectedVersion: inUse.version,
    status: 'ARCHIVED',
  });
  assert.equal(
    await code(
      forecasting.rerun(admin, created.forecast.id, { expectedVersion: archived.version }),
    ),
    'FORECAST_ARCHIVED:forecastId',
  );
  assert.equal((await forecasting.list(admin, { groupId: group.id })).length, 1);
});

test('forecast: special days leave the base and scale their own day; accuracy once days pass', async () => {
  const { group, admin } = await setup();
  await forecasting.importHistory(
    admin,
    group.id,
    Buffer.from(
      [
        'interval_start,channel,offered,handled,abandoned,aht_sec',
        '2026-12-21 09:00,VOICE,10,10,0,180',
        '2026-12-28 09:00,VOICE,1000,1000,0,180',
      ].join('\n'),
    ),
  );
  await forecasting.createSpecialDay(admin, { dateLocal: '2026-12-28', name: 'Year end' });
  await forecasting.createSpecialDay(admin, {
    groupId: group.id,
    dateLocal: '2027-01-04',
    name: 'Campaign',
    volumeFactor: 2,
  });
  assert.equal(
    await code(forecasting.createSpecialDay(admin, { dateLocal: '2026-12-28', name: 'Again' })),
    'SPECIAL_DAY_TAKEN:dateLocal',
  );
  const created = await forecasting.create(admin, {
    groupId: group.id,
    name: 'Campaign week',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
  });
  const nine = created.intervals.find((slot) => slot.intervalStart === '2027-01-04T02:00:00.000Z')!;
  // the year-end Monday is out of the base; the campaign doubles the one Monday left
  assert.equal(nine.volume, 20);
  assert.equal(created.forecast.historyDays, 1);
  assert.deepEqual(created.accuracy.byDay, []);
  const early = await forecasting.accuracy(admin, created.forecast.id);
  assert.equal(early.passedEnd, null);
  assert.deepEqual(early.channels, []);

  // a day later the Monday has actuals: 15 calls at 09:00 against a forecast of 20
  now = new Date('2027-01-05T05:00:00Z');
  try {
    await forecasting.importHistory(
      admin,
      group.id,
      Buffer.from(
        [
          'interval_start,channel,offered,handled,abandoned,aht_sec',
          '2027-01-04 09:00,VOICE,15,15,0,180',
        ].join('\n'),
      ),
    );
    const later = await forecasting.get(admin, created.forecast.id);
    const monday = later.accuracy.byDay.find((day) => day.dateLocal === '2027-01-04')!;
    assert.equal(monday.actual, 15);
    assert.equal(monday.forecast, 20);
    // |15 − 20| / 15
    assert.equal(monday.wapePct, 33.33);

    const report = await forecasting.accuracy(admin, created.forecast.id);
    assert.equal(report.passedEnd, '2027-01-04');
    const [voice] = report.channels;
    assert.equal(report.channels.length, 1);
    assert.equal(voice!.channel, 'VOICE');
    assert.equal(voice!.days.length, 1);
    assert.equal(voice!.total.measuredDays, 1);
    assert.equal(voice!.total.wapePct, 33.33);
    assert.equal(voice!.total.actualAhtSec, 180);
    assert.equal(voice!.hours[9]!.daysUnder, 1);

    // the Tuesday passes without one measured interval: no data, not a day of zero calls
    now = new Date('2027-01-06T05:00:00Z');
    const next = (await forecasting.accuracy(admin, created.forecast.id)).channels[0]!;
    assert.deepEqual(
      next.days.map((day) => day.measured),
      [true, false],
    );
    // nothing was forecast for it either, so it reads as a closed day
    assert.equal(next.total.missingDays, 0);
    assert.equal(next.total.wapePct, 33.33);

    // a channel without one measured day has no accuracy: it is left out of the summary, not 100% wrong
    const mixed = await forecasting.create(admin, {
      groupId: group.id,
      name: 'Two channels',
      startDate: '2027-01-04',
      weeks: 1,
      channels: ['VOICE', 'LINE'],
    });
    assert.deepEqual(
      mixed.accuracy.byChannel.map((row) => [row.channel, row.actual]),
      [['VOICE', 15]],
    );
    const line = (await forecasting.accuracy(admin, mixed.forecast.id)).channels.find(
      (row) => row.channel === 'LINE',
    )!;
    assert.equal(line.total.measuredDays, 0);

    // another tenant cannot read it
    const other = await setup();
    await assert.rejects(forecasting.accuracy(other.admin, created.forecast.id), {
      code: 'FORECAST_NOT_FOUND',
    });
  } finally {
    now = new Date('2027-01-03T05:00:00Z');
  }
});

test('forecast: no history still gives a forecast to fill in by hand; bad input is refused', async () => {
  const { group, admin } = await setup();
  const empty = await forecasting.create(admin, {
    groupId: group.id,
    name: 'Fresh',
    startDate: '2027-01-04',
    weeks: 2,
    channels: ['LINE', 'VOICE'],
  });
  assert.equal(empty.forecast.historyDays, 0);
  assert.deepEqual(empty.forecast.channels, ['VOICE', 'LINE']);
  assert.equal(empty.forecast.chatConcurrency, 2);
  assert.equal(empty.forecast.shrinkagePct, 20);
  assert.ok(empty.requirements.every((row) => row.onFloor === 0));
  assert.equal(
    await code(() =>
      forecasting.create(admin, {
        groupId: group.id,
        name: 'X',
        startDate: '2027-01-04',
        weeks: 5,
        channels: ['VOICE'],
      }),
    ),
    'INVALID_INPUT:weeks',
  );
  assert.equal(
    await code(() =>
      forecasting.create(admin, {
        groupId: group.id,
        name: 'X',
        startDate: '2027-01-04',
        weeks: 1,
        channels: ['FAX'],
      }),
    ),
    'INVALID_INPUT:channels',
  );
  assert.equal(
    await code(
      forecasting.bulkEdit(admin, empty.forecast.id, {
        expectedVersion: empty.forecast.version,
        kind: 'SET',
        volume: 5,
        selection: { channels: ['EMAIL'] },
      }),
    ),
    'INVALID_INPUT:selection.channels',
  );
});

test('schedule staffing: IN_USE forecast against the planned people, lunch and SL included', async () => {
  const { tenantId, group, admin } = await setup();
  await forecasting.importHistory(
    admin,
    group.id,
    Buffer.from(
      [
        'interval_start,channel,offered,handled,abandoned,aht_sec',
        '2026-12-21 09:00,VOICE,50,50,0,180',
        '2026-12-28 09:00,VOICE,50,50,0,180',
      ].join('\n'),
    ),
  );
  const created = await forecasting.create(admin, {
    groupId: group.id,
    name: 'January',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
    maxOccupancyPct: 100,
  });
  const nine = created.requirements.find(
    (row) => row.intervalStart === '2027-01-04T02:00:00.000Z',
  )!;
  // 10 Erlangs at 80/20 → 14 on the floor (13 gives 79.6%), ÷ 0.8 → 18 to schedule
  assert.deepEqual([nine.onFloor, nine.scheduled], [14, 18]);
  const template = await wfm.createShiftTemplate(admin, {
    siteId: group.siteId,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 540,
    segments: [{ activity: 'LUNCH', offsetMin: 240, durationMin: 60 }],
  });
  const agents = Array.from({ length: 15 }, () => randomUUID());
  await owner.user.createMany({
    data: agents.map((id, index) => ({
      id,
      tenantId,
      role: 'AGENT' as const,
      displayName: `Agent ${index}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    })),
  });
  for (const userId of agents)
    await groups.addMember(admin, group.id, { userId, role: 'PRIMARY', startDate: '2027-01-01' });
  const schedule = await wfm.createSchedule(admin, {
    siteId: group.siteId,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  await wfm.setAssignments(admin, schedule.id, {
    changes: agents.map((userId) => ({ userId, dateLocal: '2027-01-04', templateId: template.id })),
  });

  // a READY forecast is not used yet
  const before = await forecasting.scheduleStaffing(admin, schedule.id);
  assert.deepEqual(before.forecasts, []);
  assert.deepEqual(before.groupsWithoutForecast, [{ id: group.id, name: 'Care' }]);
  assert.equal(before.days[0]!.coveragePct, null);
  assert.equal(before.days[0]!.intervals.find((slot) => slot.minuteLocal === 540)!.planned, 15);

  await forecasting.setStatus(admin, created.forecast.id, {
    expectedVersion: created.forecast.version,
    status: 'IN_USE',
  });
  const staffing = await forecasting.scheduleStaffing(admin, schedule.id);
  assert.deepEqual(staffing.forecasts, [
    { id: created.forecast.id, name: 'January', groupId: group.id },
  ]);
  assert.deepEqual(staffing.groupsWithoutForecast, []);
  assert.equal(staffing.days.length, 7);
  const monday = staffing.days[0]!;
  assert.deepEqual(
    [monday.dateLocal, monday.requiredPeak, monday.requiredIntervals, monday.shortIntervals],
    ['2027-01-04', 18, 1, 1],
  );
  assert.equal(monday.coveragePct, 83.33);
  assert.equal(monday.minNet, -3);
  // 15 planned × 14/18 = 11.67 → 11 agents for 10 Erlangs
  assert.equal(
    monday.projectedSlPct,
    Math.round(queueOutcome(11, 10, 180, 20).serviceLevel * 10_000) / 100,
  );
  assert.deepEqual(
    monday.intervals.find((slot) => slot.minuteLocal === 540),
    { intervalStart: '2027-01-04T02:00:00.000Z', minuteLocal: 540, required: 18, planned: 15 },
  );
  // lunch 13:00–14:00 plans nobody; the shift ends at 18:00
  assert.equal(
    monday.intervals.find((slot) => slot.minuteLocal === 780),
    undefined,
  );
  assert.equal(monday.intervals.find((slot) => slot.minuteLocal === 1065)!.planned, 15);
  assert.equal(
    monday.intervals.find((slot) => slot.minuteLocal === 1080),
    undefined,
  );
  const tuesday = staffing.days[1]!;
  assert.deepEqual([tuesday.requiredIntervals, tuesday.coveragePct, tuesday.minNet], [0, null, 0]);
  assert.equal(tuesday.projectedSlPct, null);
  assert.equal(
    await code(forecasting.scheduleStaffing(admin, randomUUID())),
    'SCHEDULE_NOT_FOUND:scheduleId',
  );
});

test('schedule staffing: forecasts per channel add up, night shifts cross in, only the forecast groups count', async () => {
  const { tenantId, group, admin } = await setup();
  await forecasting.importHistory(
    admin,
    group.id,
    Buffer.from(
      [
        'interval_start,channel,offered,handled,abandoned,aht_sec',
        '2026-12-21 09:00,VOICE,50,50,0,180',
        '2026-12-28 09:00,VOICE,50,50,0,180',
        '2026-12-21 09:00,FACEBOOK,20,20,0,300',
        '2026-12-28 09:00,FACEBOOK,20,20,0,300',
      ].join('\n'),
    ),
  );
  const voice = await forecasting.create(admin, {
    groupId: group.id,
    name: 'Voice',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
  });
  await forecasting.setStatus(admin, voice.forecast.id, {
    expectedVersion: voice.forecast.version,
    status: 'IN_USE',
  });
  now = new Date(now.getTime() + 1_000);
  const chat = await forecasting.create(admin, {
    groupId: group.id,
    name: 'Messaging',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['FACEBOOK'],
  });
  await forecasting.setStatus(admin, chat.forecast.id, {
    expectedVersion: chat.forecast.version,
    status: 'IN_USE',
  });
  const at = (rows: { intervalStart: string; scheduled: number }[]) =>
    rows.find((row) => row.intervalStart === '2027-01-04T02:00:00.000Z')!.scheduled;
  const required = at(voice.requirements) + at(chat.requirements);
  assert.ok(at(chat.requirements) > 0);

  const people = Array.from({ length: 4 }, () => randomUUID());
  await owner.user.createMany({
    data: people.map((id, index) => ({
      id,
      tenantId,
      role: 'AGENT' as const,
      displayName: `Person ${index}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    })),
  });
  // the last person belongs to no group with a forecast
  for (const userId of people.slice(0, 3))
    await groups.addMember(admin, group.id, { userId, role: 'PRIMARY', startDate: '2027-01-01' });
  const day = await wfm.createShiftTemplate(admin, {
    siteId: group.siteId,
    code: 'D1',
    name: 'Day',
    startLocal: '09:00',
    durationMin: 480,
    segments: [],
  });
  const night = await wfm.createShiftTemplate(admin, {
    siteId: group.siteId,
    code: 'N1',
    name: 'Night',
    startLocal: '22:00',
    durationMin: 540,
    segments: [],
  });
  const previous = await wfm.createSchedule(admin, {
    siteId: group.siteId,
    name: 'Week 0',
    periodStart: '2026-12-28',
    periodEnd: '2027-01-03',
  });
  await wfm.setAssignments(admin, previous.id, {
    changes: [{ userId: people[0]!, dateLocal: '2027-01-03', templateId: night.id }],
  });
  const schedule = await wfm.createSchedule(admin, {
    siteId: group.siteId,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
  });
  await wfm.setAssignments(admin, schedule.id, {
    changes: people
      .slice(1)
      .map((userId) => ({ userId, dateLocal: '2027-01-04', templateId: day.id })),
  });

  const staffing = await forecasting.scheduleStaffing(admin, schedule.id);
  assert.deepEqual(
    staffing.forecasts.map((forecast) => forecast.name),
    ['Messaging', 'Voice'],
  );
  const monday = staffing.days[0]!;
  const slot = (minute: number) => monday.intervals.find((row) => row.minuteLocal === minute);
  // both channels count; two members are planned, the person outside the group is not
  assert.deepEqual(slot(540), {
    intervalStart: '2027-01-04T02:00:00.000Z',
    minuteLocal: 540,
    required,
    planned: 2,
  });
  assert.notEqual(monday.projectedSlPct, null);
  // the night shift of the previous schedule covers 00:00–07:00
  assert.equal(slot(0)!.planned, 1);
  assert.equal(slot(405)!.planned, 1);
  assert.equal(slot(420), undefined);

  const stranger = await setup();
  assert.equal(
    await code(forecasting.scheduleStaffing(stranger.admin, schedule.id)),
    'SCHEDULE_NOT_FOUND:scheduleId',
  );
});

test('another tenant sees none of it', async () => {
  const first = await setup();
  const second = await setup();
  const created = await forecasting.create(first.admin, {
    groupId: first.group.id,
    name: 'Mine',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
  });
  assert.equal(
    await code(forecasting.get(second.admin, created.forecast.id)),
    'FORECAST_NOT_FOUND:forecastId',
  );
  assert.deepEqual(await forecasting.list(second.admin), []);
  assert.equal(
    await code(forecasting.importHistory(second.admin, first.group.id, Buffer.from('x'))),
    'PLANNING_GROUP_NOT_FOUND:groupId',
  );
});
