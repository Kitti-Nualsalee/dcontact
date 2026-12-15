import assert from 'node:assert/strict';
import test from 'node:test';
import { WfmApiError } from './api.js';
import type { ForecastDetail, ForecastInterval } from './api.js';
import {
  ahtOf,
  ahtText,
  bulkSelection,
  coverageTone,
  staffingHidden,
  dayStaffing,
  daySl,
  forecastDates,
  minuteLabel,
  minuteOf,
  nextMonday,
  staffingSummary,
  volumeOf,
  volumeTotal,
} from './forecast-model.js';

const slot = (
  minute: number,
  volume: number,
  ahtSec: number,
  source: ForecastInterval['source'] = 'MODEL',
  channel: ForecastInterval['channel'] = 'VOICE',
): ForecastInterval => ({
  channel,
  intervalStart: new Date(Date.UTC(2027, 0, 4, -7, minute)).toISOString(),
  dateLocal: '2027-01-04',
  minuteLocal: minute,
  volume,
  ahtSec,
  source,
  modelVolume: volume,
  modelAhtSec: ahtSec,
});

test('#1222 times and handle times read and print the way planners type them', () => {
  assert.equal(minuteLabel(0), '00:00');
  assert.equal(minuteLabel(570), '09:30');
  assert.equal(minuteOf('9:15'), 555);
  assert.equal(minuteOf('24:00'), 1440);
  assert.equal(minuteOf('24:15'), undefined);
  assert.equal(minuteOf('12:60'), undefined);
  assert.equal(ahtText(302), '5:02');
  assert.equal(ahtOf('5:02'), 302);
  assert.equal(ahtOf('180'), 180);
  assert.equal(ahtOf('5:75'), undefined);
  assert.equal(ahtOf('1441:00'), undefined);
  assert.equal(volumeOf('33.33'), 33.33);
  assert.equal(volumeOf('1.234'), undefined);
  assert.equal(volumeOf('10001'), undefined);
  assert.equal(volumeOf('-1'), undefined);
});

test('#1222 dates of a forecast and the next Monday', () => {
  assert.equal(nextMonday('2027-01-03'), '2027-01-04');
  assert.equal(nextMonday('2027-01-04'), '2027-01-11');
  assert.deepEqual(forecastDates({ startDate: '2027-01-30', endDate: '2027-02-02' }), [
    '2027-01-30',
    '2027-01-31',
    '2027-02-01',
    '2027-02-02',
  ]);
});

test('#1222 totals weight handle time by volume and count where values came from', () => {
  const total = volumeTotal([
    slot(540, 30, 200),
    slot(555, 10, 400, 'MANUAL'),
    slot(570, 0, 999, 'IMPORT'),
  ]);
  assert.equal(total.volume, 40);
  assert.equal(total.ahtSec, 250);
  assert.deepEqual([total.manual, total.imported, total.intervals], [1, 1, 3]);
  assert.equal(volumeTotal([slot(540, 5, 100, 'MODEL', 'LINE')], { channel: 'VOICE' }).volume, 0);
});

test('#1222 staffing of a day adds the channels up; SL is weighted by calls', () => {
  const voice = slot(540, 40, 180);
  const chat = slot(540, 10, 300, 'MODEL', 'LINE');
  const later = slot(555, 20, 180);
  const requirement = (
    from: ForecastInterval,
    onFloor: number,
    scheduled: number,
    sl: number | null,
  ) => ({
    channel: from.channel,
    intervalStart: from.intervalStart,
    workloadErlangs: 1,
    onFloor,
    scheduled,
    expectedSlPct: sl,
    expectedAsaSec: null,
    occupancyPct: null,
  });
  const detail = {
    intervals: [voice, chat, later],
    requirements: [
      requirement(voice, 10, 13, 90),
      requirement(chat, 2, 3, null),
      requirement(later, 6, 8, 60),
    ],
  } as unknown as ForecastDetail;
  const points = dayStaffing(detail, '2027-01-04');
  assert.deepEqual(
    points.map((point) => [point.minuteLocal, point.volume, point.onFloor, point.scheduled]),
    [
      [540, 50, 12, 16],
      [555, 20, 6, 8],
    ],
  );
  assert.deepEqual(staffingSummary(points), {
    volume: 70,
    peakOnFloor: 12,
    peakOnFloorAt: 540,
    peakScheduled: 16,
    personHours: 6,
  });
  // (40 × 90 + 20 × 60) / 60 = 80
  assert.equal(daySl(detail.requirements, detail.intervals, '2027-01-04'), 80);
  assert.equal(daySl(detail.requirements, detail.intervals, '2027-01-05'), null);
});

test('#1222 a day of the schedule reads none, ok, short or critical', () => {
  const day = (coveragePct: number | null, shortIntervals: number, requiredIntervals: number) => ({
    dateLocal: '2027-01-04',
    requiredPeak: 1,
    requiredIntervals,
    shortIntervals,
    coveragePct,
    minNet: null,
    projectedSlPct: null,
    intervals: [],
  });
  assert.equal(coverageTone(day(null, 0, 0)), 'none');
  assert.equal(coverageTone(day(100, 0, 40)), 'ok');
  assert.equal(coverageTone(day(97, 4, 40)), 'short');
  assert.equal(coverageTone(day(80, 5, 40)), 'critical');
});

test('#1222 staffing rows hide only when forecasts are off or not allowed', () => {
  assert.equal(staffingHidden(new WfmApiError(404)), true);
  assert.equal(staffingHidden(new WfmApiError(403, 'FORBIDDEN')), true);
  assert.equal(staffingHidden(new WfmApiError(500)), false);
  assert.equal(staffingHidden(new TypeError('network')), false);
});

test('a bulk edit names its hours the way the API reads them', () => {
  const days = { fromDate: '2027-01-04', toDate: '2027-01-08' };
  assert.deepEqual(bulkSelection('VOICE', days, { fromMinute: 480, toMinute: 1440 }), {
    channels: ['VOICE'],
    ...days,
    fromLocal: '08:00',
    toLocal: '24:00',
    weekdays: [],
  });
});
