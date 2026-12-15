import assert from 'node:assert/strict';
import test from 'node:test';
import {
  concurrentStaffing,
  deferrableStaffing,
  erlangC,
  forecastModel,
  weeksOfHistory,
  immediateStaffing,
  intervalsOfDay,
  parseHistoryCsv,
  queueOutcome,
  scheduledFor,
  selects,
  channelAccuracy,
  type AccuracySlot,
  wape,
  type HistoryInterval,
  type StaffingTargets,
  plannedByInterval,
  projectedVoice,
} from './wfm-forecast-rules.js';

const targets: StaffingTargets = {
  slTargetPct: 80,
  slThresholdSec: 20,
  maxOccupancyPct: 100,
  shrinkagePct: 0,
  chatConcurrency: 1,
  chatSlowdownPct: 20,
  deferrableSlaHours: 1,
};

test('Erlang C matches the textbook case: 10 erlangs, AHT 180 s, 80/20', () => {
  // 50 calls in 15 minutes at 180 s = 10 erlangs
  // reference values from the factorial form of Erlang C
  assert.ok(Math.abs(erlangC(13, 10) - 0.28527) < 0.00001);
  assert.ok(Math.abs(erlangC(14, 10) - 0.17413) < 0.00001);
  // 13 agents fall just short of 80%, so 14 are needed
  assert.ok(Math.abs(queueOutcome(13, 10, 180, 20).serviceLevel - 0.79559) < 0.00001);
  const row = immediateStaffing({ volume: 50, ahtSec: 180 }, targets);
  assert.equal(row.workloadErlangs, 10);
  assert.equal(row.onFloor, 14);
  assert.equal(row.expectedSlPct, 88.84);
  assert.equal(row.expectedAsaSec, 7.84);
  assert.equal(row.occupancyPct, 71.43);
});

test('Erlang C: no agents keep up when N ≤ A, and no work needs nobody', () => {
  assert.equal(erlangC(10, 10), 1);
  assert.equal(queueOutcome(10, 10, 180, 20).serviceLevel, 0);
  assert.deepEqual(immediateStaffing({ volume: 0, ahtSec: 180 }, targets), {
    workloadErlangs: 0,
    onFloor: 0,
    scheduled: 0,
    expectedSlPct: null,
    expectedAsaSec: null,
    occupancyPct: null,
  });
});

test('the occupancy ceiling raises the floor above what the service level alone needs', () => {
  const row = immediateStaffing({ volume: 50, ahtSec: 180 }, { ...targets, maxOccupancyPct: 60 });
  // 10 / 0.6 = 16.7 → 17
  assert.equal(row.onFloor, 17);
  assert.ok(row.occupancyPct! <= 60);
});

test('shrinkage: 10 on the floor at 20% is 13 to schedule; whole numbers stay whole', () => {
  assert.equal(scheduledFor(10, 20), 13);
  assert.equal(scheduledFor(8, 20), 10);
  assert.equal(scheduledFor(0, 30), 0);
  assert.equal(
    immediateStaffing({ volume: 50, ahtSec: 180 }, { ...targets, shrinkagePct: 30 }).scheduled,
    20,
  );
});

test('chat: slots solved with the stretched AHT, then divided by chats per agent', () => {
  const one = concurrentStaffing({ volume: 50, ahtSec: 180 }, targets);
  assert.equal(one.onFloor, 14);
  // c = 3, α = 20%: AHT 180 × 1.4 = 252 s → 14 erlangs of slots
  const three = concurrentStaffing({ volume: 50, ahtSec: 180 }, { ...targets, chatConcurrency: 3 });
  assert.equal(three.workloadErlangs, 14);
  // 14 erlangs of 252 s chats reach 80/20 with 18 slots: 6 agents of 3 chats
  assert.equal(three.onFloor, 6);
  assert.equal(three.occupancyPct, 77.78);
});

test('email: the window load at the occupancy ceiling, never Erlang C', () => {
  // 1-hour SLA = 4 intervals; 8 emails of 900 s in the first interval = 8 erlang-intervals spread over 4
  const rows = deferrableStaffing(
    [
      { volume: 8, ahtSec: 900 },
      { volume: 0, ahtSec: 900 },
      { volume: 0, ahtSec: 900 },
      { volume: 0, ahtSec: 900 },
      { volume: 0, ahtSec: 900 },
    ],
    targets,
  );
  assert.deepEqual(
    rows.map((row) => row.onFloor),
    [2, 0, 0, 0, 0],
  );
  assert.equal(rows[0]!.expectedSlPct, null);
});

test('a day has 96 intervals, 92 or 100 when the clocks change', () => {
  assert.equal(intervalsOfDay('Asia/Bangkok', '2027-01-04').length, 96);
  assert.equal(intervalsOfDay('America/New_York', '2027-03-14').length, 92);
  assert.equal(intervalsOfDay('America/New_York', '2027-11-07').length, 100);
  assert.equal(
    intervalsOfDay('Asia/Bangkok', '2027-01-04')[0]!.toISOString(),
    '2027-01-03T17:00:00.000Z',
  );
});

function history(date: string, minute: number, offered: number, ahtSec = 300): HistoryInterval {
  return {
    channel: 'VOICE',
    dateLocal: date,
    minuteLocal: minute,
    offered,
    handled: offered,
    ahtSec,
  };
}

test('forecast: same weekday weighted towards the latest week, special days left out and scaled', () => {
  // Mondays 2026-12-14, 12-21, 12-28; the forecast starts Monday 2027-01-04
  const result = forecastModel({
    timeZone: 'Asia/Bangkok',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE'],
    historyWeeks: 4,
    historyEndDate: '2027-01-03',
    history: [
      history('2026-12-14', 540, 10, 200),
      history('2026-12-21', 540, 20, 400),
      history('2026-12-28', 540, 1000), // a special day: left out
      history('2026-12-22', 540, 99), // a Tuesday: not a Monday
    ],
    specialDays: [
      { dateLocal: '2026-12-28', volumeFactor: 1, ahtFactor: 1, excludeFromHistory: true },
      { dateLocal: '2027-01-05', volumeFactor: 0.5, ahtFactor: 2, excludeFromHistory: true },
    ],
  });
  assert.equal(result.historyDays, 3);
  const monday = result.slots.find(
    (slot) => slot.dateLocal === '2027-01-04' && slot.intervalStart.getUTCHours() === 2,
  );
  // 09:00 Bangkok = 02:00Z; weights 2 (12-21) and 1 (12-14): (2·20 + 10) / 3 = 16.67
  assert.equal(monday!.volume, 16.67);
  // AHT weighted by handled × weight: (2·20·400 + 10·200) / 50 = 360
  assert.equal(monday!.ahtSec, 360);
  // the next interval had no work on either Monday: zero, with the day's AHT
  const next = result.slots.find(
    (slot) =>
      slot.dateLocal === '2027-01-04' &&
      slot.intervalStart.toISOString() === '2027-01-04T02:15:00.000Z',
  );
  assert.equal(next!.volume, 0);
  assert.equal(next!.ahtSec, 360);
  // Tuesday 2027-01-05 is special: half the volume, twice the AHT of the one Tuesday
  const tuesday = result.slots.find(
    (slot) =>
      slot.dateLocal === '2027-01-05' &&
      slot.intervalStart.getUTCHours() === 2 &&
      slot.intervalStart.getUTCMinutes() === 0,
  );
  assert.equal(tuesday!.volume, 49.5);
  assert.equal(tuesday!.ahtSec, 600);
  assert.equal(result.slots.length, 7 * 96);
});

test('forecast: no history at all gives zeros and says so', () => {
  const result = forecastModel({
    timeZone: 'Asia/Bangkok',
    startDate: '2027-01-04',
    weeks: 2,
    channels: ['VOICE', 'LINE'],
    historyWeeks: 8,
    historyEndDate: '2027-01-03',
    history: [],
    specialDays: [],
  });
  assert.equal(result.historyDays, 0);
  assert.equal(result.slots.length, 14 * 96 * 2);
  assert.ok(result.slots.every((slot) => slot.volume === 0 && slot.ahtSec === 0));
});

test('WAPE sums the errors over the actuals and is undefined without actuals', () => {
  assert.equal(
    wape([
      { actual: 10, forecast: 8 },
      { actual: 0, forecast: 2 },
      { actual: 10, forecast: 10 },
    ]),
    20,
  );
  assert.equal(wape([{ actual: 0, forecast: 3 }]), null);
});

test('history file: zoned and wall-clock stamps, bad rows reported by line and field without content', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  const csv = [
    'interval_start,channel,offered,handled,abandoned,aht_sec,answered_in_sl',
    '2027-01-04T09:00:00+07:00,VOICE,10,9,1,240,8',
    '2027-01-04 09:15,voice,5,5,0,200,',
    '2027-01-04 09:10,VOICE,5,5,0,200,0',
    '2027-01-04 09:30,FAX,5,5,0,200,0',
    '2027-01-04 09:45,VOICE,5,6,0,200,0',
    '2027-01-04T09:00:00+07:00,VOICE,1,1,0,1,0',
    '2027-02-01 09:00,VOICE,1,1,0,1,0',
    '2027-01-04 10:00,VOICE,x,1,0,1,0',
    '',
  ].join('\r\n');
  const parsed = parseHistoryCsv(csv, 'Asia/Bangkok', now);
  assert.equal(parsed.rowCount, 8);
  assert.deepEqual(
    parsed.rows.map((row) => [
      row.intervalStart.toISOString(),
      row.channel,
      row.offered,
      row.answeredInSl,
    ]),
    [
      ['2027-01-04T02:00:00.000Z', 'VOICE', 10, 8],
      ['2027-01-04T02:15:00.000Z', 'VOICE', 5, 0],
    ],
  );
  assert.deepEqual(parsed.errors, [
    { line: 4, field: 'interval_start', code: 'NOT_ON_INTERVAL' },
    { line: 5, field: 'channel', code: 'INVALID' },
    { line: 6, field: 'offered', code: 'COUNTS' },
    { line: 7, field: 'interval_start', code: 'DUPLICATE' },
    { line: 8, field: 'interval_start', code: 'IN_FUTURE' },
    { line: 9, field: 'offered', code: 'INVALID' },
  ]);
});

test('history file: a missing or unknown column rejects the file', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  assert.throws(
    () => parseHistoryCsv('interval_start,channel,offered\n', 'Asia/Bangkok', now),
    /handled/,
  );
  assert.throws(
    () =>
      parseHistoryCsv(
        'interval_start,channel,offered,handled,abandoned,aht_sec,name\n',
        'Asia/Bangkok',
        now,
      ),
    /header/,
  );
});

test('a bulk selection matches channel, dates, wall-clock range and weekdays', () => {
  const selection = {
    channels: ['VOICE'] as const,
    fromDate: '2027-01-04',
    toDate: '2027-01-10',
    fromMinute: 480,
    toMinute: 720,
    weekdays: [1],
  };
  assert.equal(
    selects(selection, { channel: 'VOICE', dateLocal: '2027-01-04', minuteLocal: 480 }),
    true,
  );
  assert.equal(
    selects(selection, { channel: 'VOICE', dateLocal: '2027-01-04', minuteLocal: 720 }),
    false,
  );
  assert.equal(
    selects(selection, { channel: 'VOICE', dateLocal: '2027-01-05', minuteLocal: 600 }),
    false,
  );
  assert.equal(
    selects(selection, { channel: 'LINE', dateLocal: '2027-01-04', minuteLocal: 600 }),
    false,
  );
});

test('forecast: each channel is averaged over its own history, and the shortest history is reported', () => {
  // VOICE has four Mondays, LINE only the last one, both at 100 per interval
  const mondays = ['2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28'];
  const result = forecastModel({
    timeZone: 'Asia/Bangkok',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['VOICE', 'LINE'],
    historyWeeks: 8,
    historyEndDate: '2027-01-03',
    history: [
      ...mondays.map((date) => history(date, 540, 100)),
      { ...history('2026-12-28', 540, 100), channel: 'LINE' as const },
    ],
    specialDays: [],
  });
  const at = (channel: string) =>
    result.slots.find(
      (slot) =>
        slot.channel === channel && slot.intervalStart.toISOString() === '2027-01-04T02:00:00.000Z',
    )!;
  assert.equal(at('VOICE').volume, 100);
  assert.equal(at('LINE').volume, 100);
  assert.equal(result.historyDays, 1);
});

test('forecast: volume and AHT stay inside the column limits', () => {
  const result = forecastModel({
    timeZone: 'Asia/Bangkok',
    startDate: '2027-01-04',
    weeks: 1,
    channels: ['EMAIL'],
    historyWeeks: 4,
    historyEndDate: '2027-01-03',
    history: [{ ...history('2026-12-28', 540, 9000, 50_000), channel: 'EMAIL' as const }],
    specialDays: [
      { dateLocal: '2027-01-04', volumeFactor: 2, ahtFactor: 2, excludeFromHistory: true },
    ],
  });
  const nine = result.slots.find(
    (slot) => slot.intervalStart.toISOString() === '2027-01-04T02:00:00.000Z',
  )!;
  assert.equal(nine.volume, 10_000);
  assert.equal(nine.ahtSec, 86_400);
});

test('email: the last day of the horizon is staffed like the others', () => {
  // a constant 30 emails of 300 s per interval for two days, 24-hour SLA
  const demands = Array.from({ length: 192 }, () => ({ volume: 30, ahtSec: 300 }));
  const rows = deferrableStaffing(demands, { ...targets, deferrableSlaHours: 24 });
  assert.ok(rows.every((row) => row.onFloor === 10));
});

test('Erlang search stays fast at extreme targets and volume', () => {
  const started = Date.now();
  for (let i = 0; i < 2688; i += 1)
    immediateStaffing(
      { volume: 10_000, ahtSec: 600 },
      { ...targets, slTargetPct: 100, slThresholdSec: 1 },
    );
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('history file: dates and times that do not exist are refused, not rolled over', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  const parsed = parseHistoryCsv(
    [
      'interval_start,channel,offered,handled,abandoned,aht_sec',
      '2026-02-31 08:15,VOICE,1,1,0,1',
      '2026-11-02 99:75,VOICE,1,1,0,1',
      '2026-02-31T08:15:00+07:00,VOICE,1,1,0,1',
      '2026-11-02 08:15,VOICE,20000,1,0,1',
    ].join('\n'),
    'Asia/Bangkok',
    now,
  );
  assert.deepEqual(parsed.rows, []);
  assert.deepEqual(parsed.errors, [
    { line: 2, field: 'interval_start', code: 'INVALID' },
    { line: 3, field: 'interval_start', code: 'INVALID' },
    { line: 4, field: 'interval_start', code: 'INVALID' },
    { line: 5, field: 'offered', code: 'INVALID' },
  ]);
});

test('#1222 a person counts in an interval with at least 60% productive time', () => {
  const at = (minute: number) => Date.UTC(2027, 0, 4, 2, 0) + minute * 60_000;
  const planned = plannedByInterval([
    // 09:00–10:00 with a break 09:20–09:30: the second quarter has 5 of 15 productive minutes
    { startMs: at(0), endMs: at(60), away: [{ startMs: at(20), endMs: at(30) }] },
    // starts at 09:05: 10 of 15 minutes (66%) counts, a start at 09:07 (53%) would not
    { startMs: at(5), endMs: at(30), away: [] },
    { startMs: at(7), endMs: at(15), away: [] },
  ]);
  assert.equal(planned.get(at(0)), 2);
  assert.equal(planned.get(at(15)), 1);
  assert.equal(planned.get(at(30)), 1);
  assert.equal(planned.get(at(45)), 1);
  assert.equal(planned.has(at(60)), false);
});

test('#1222 projected voice SL takes shrinkage off the planned people and shares them by need', () => {
  // 50 calls × 180 s = 10 Erlangs; 14 on the floor at 20% shrinkage = 18 to schedule
  const voice = {
    scheduled: 18,
    onFloor: 14,
    voiceOnFloor: 14,
    voiceVolume: 50,
    voiceAhtSec: 180,
    slThresholdSec: 20,
  };
  const full = projectedVoice(18, [voice]);
  assert.equal(full.offered, 50);
  assert.ok(Math.abs(full.withinSl / 50 - queueOutcome(14, 10, 180, 20).serviceLevel) < 1e-9);
  // planned 13 → 13 × 14/18 = 10.1 → 10 agents for 10 Erlangs: nothing answered in time
  assert.equal(projectedVoice(13, [voice]).withinSl, 0);
  // a chat group asks for as many again: the same 18 people split, voice gets half
  const chat = { ...voice, voiceOnFloor: 0, voiceVolume: 0 };
  const shared = projectedVoice(18, [voice, chat]);
  assert.equal(shared.offered, 50);
  assert.equal(shared.withinSl, 0);
  assert.deepEqual(projectedVoice(0, []), { offered: 0, withinSl: 0 });
  // calls typed with no handle time are answered at once, like queueOutcome at zero Erlangs
  assert.deepEqual(projectedVoice(0, [{ ...voice, voiceAhtSec: 0 }]), {
    offered: 50,
    withinSl: 50,
  });
});

test('forecast: history is counted in weeks, so a centre closed at weekends is not short of it', () => {
  const weekdays = (from: string, count: number) =>
    Array.from({ length: count }, (_, i) =>
      new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
    ).filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
  const weeks = (days: string[], offered = 100, others: [string, number][] = []) =>
    weeksOfHistory(new Map([...days.map((day): [string, number] => [day, offered]), ...others]));
  // Monday 2026-11-02 to Friday 2026-12-11: six working weeks, 30 days
  const six = weekdays('2026-11-02', 40);
  assert.equal(six.length, 30);
  assert.equal(weeks(six), 6);
  assert.equal(weeks(weekdays('2026-11-02', 33)), 5);
  // one more Monday, a one-off Saturday or a holiday changes nothing
  assert.equal(weeks([...six, '2026-12-14']), 6);
  assert.equal(weeks([...six, '2026-11-07']), 6);
  assert.equal(weeks(six.filter((day) => day !== '2026-12-10')), 6);
  // a few stray calls on three Sundays do not make Sunday a working day
  const sundays = ['2026-11-22', '2026-12-06', '2026-12-13'];
  assert.equal(
    weeks(
      six,
      100,
      sundays.map((day) => [day, 5]),
    ),
    6,
  );
  // Saturdays opened three weeks ago: their forecast has three samples, so the history is short
  const saturdays = ['2026-11-28', '2026-12-05', '2026-12-12'];
  assert.equal(
    weeks(
      six,
      100,
      saturdays.map((day) => [day, 40]),
    ),
    3,
  );
  assert.equal(weeks(['2026-11-02', '2026-12-14']), 2);
  // days measured without any work are still days of history
  assert.equal(weeks(six, 0), 6);
  assert.equal(weeks([]), 0);
});

test('channelAccuracy: days without a measured interval are missing and in no total', () => {
  const slot = (
    dateLocal: string,
    minuteLocal: number,
    volume: number,
    actual?: AccuracySlot['actual'],
  ): AccuracySlot => ({ dateLocal, minuteLocal, volume, ahtSec: 200, actual });
  const report = channelAccuracy('2027-01-04', [
    slot('2027-01-04', 540, 10, { offered: 12, handled: 10, ahtSec: 100 }),
    slot('2027-01-04', 555, 10, { offered: 8, handled: 5, ahtSec: 400 }),
    slot('2027-01-05', 540, 10),
    slot('2027-01-11', 540, 10, { offered: 10, handled: 0, ahtSec: 0 }),
  ]);
  assert.deepEqual(
    report.days.map((day) => [day.dateLocal, day.measured, day.actual, day.wapePct]),
    [
      ['2027-01-04', true, 20, 20],
      ['2027-01-05', false, 0, null],
      ['2027-01-11', true, 10, 0],
    ],
  );
  assert.deepEqual(
    report.weeks.map((week) => [week.startDate, week.measuredDays, week.wapePct]),
    [
      ['2027-01-04', 1, 20],
      ['2027-01-11', 1, 0],
    ],
  );
  // (2 + 2 + 0) / 30; AHT is weighted by what was handled
  assert.equal(report.total.wapePct, 13.33);
  assert.equal(report.total.forecast, 30);
  assert.equal(report.total.actualAhtSec, 200);
  assert.equal(report.total.forecastAhtSec, 200);
  assert.equal(report.total.missingDays, 1);
  // misses inside one hour cancel out: the hour as a whole was right
  assert.deepEqual(report.hours[9], {
    hour: 9,
    actual: 30,
    forecast: 30,
    daysOver: 0,
    daysUnder: 0,
  });
});

test('channelAccuracy: a week without data has no figures; a closed day is not missing', () => {
  const report = channelAccuracy('2027-01-04', [
    { dateLocal: '2027-01-04', minuteLocal: 540, volume: 10, ahtSec: 200 },
    { dateLocal: '2027-01-10', minuteLocal: 540, volume: 0, ahtSec: 200 },
  ]);
  assert.equal(report.weeks.length, 1);
  assert.equal(report.weeks[0]!.measuredDays, 0);
  assert.equal(report.weeks[0]!.wapePct, null);
  assert.equal(report.total.forecast, 0);
  assert.equal(report.total.missingDays, 1);
});
