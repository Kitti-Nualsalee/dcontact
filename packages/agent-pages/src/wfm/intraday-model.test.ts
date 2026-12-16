import assert from 'node:assert/strict';
import test from 'node:test';
import type { IntradayStaffing, IntradayView } from './api.js';
import { leadingChannel, measuredBehind, shownRange } from './intraday-model.js';

const staffing = (busy: number[], now: number): IntradayStaffing[] =>
  Array.from({ length: 96 }, (_, index) => ({
    intervalStart: String(index),
    minuteLocal: index * 15,
    phase: index < now ? 'PAST' : index === now ? 'NOW' : 'AHEAD',
    requiredForecast: 0,
    required: busy.includes(index) ? 1 : 0,
    planned: 0,
    onFloor: null,
    net: 0,
    projectedSlPct: null,
  }));

test('#1278 the charts cover the busy hours and always the current one', () => {
  const view = (busy: number[], now: number) => ({ staffing: staffing(busy, now), channels: [] });
  assert.deepEqual(shownRange(view([33, 70], 40)), [32, 72]);
  assert.deepEqual(shownRange(view([33, 70], 80)), [32, 84]);
  assert.deepEqual(shownRange(view([0, 95], 40)), [0, 96]);
});

test('#1278 the page opens on voice, else on the busiest channel', () => {
  assert.equal(leadingChannel([]), undefined);
  assert.equal(
    leadingChannel([
      { channel: 'LINE', forecastDay: 900 },
      { channel: 'VOICE', forecastDay: 1 },
    ]),
    'VOICE',
  );
  assert.equal(
    leadingChannel([
      { channel: 'WEBCHAT', forecastDay: 5 },
      { channel: 'LINE', forecastDay: 9 },
    ]),
    'LINE',
  );
});

test('#1278 numbers are behind after two intervals without a new one', () => {
  const view = (minutes: number): Pick<IntradayView, 'measuredThrough' | 'serverTime'> => ({
    measuredThrough: '2027-01-04T03:00:00.000Z',
    serverTime: new Date(Date.parse('2027-01-04T03:00:00.000Z') + minutes * 60_000).toISOString(),
  });
  assert.equal(measuredBehind(view(20)), false);
  assert.equal(measuredBehind(view(31)), true);
  assert.equal(measuredBehind({ ...view(31), measuredThrough: null }), false);
});
