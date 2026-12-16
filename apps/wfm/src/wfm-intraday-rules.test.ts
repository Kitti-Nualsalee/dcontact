import assert from 'node:assert/strict';
import test from 'node:test';
import { INTERVAL_MS } from './wfm-forecast-rules.js';
import {
  REFORECAST_MAX,
  REFORECAST_MIN,
  mergeSpans,
  presenceOf,
  reforecastFactors,
  staffingGaps,
  type MeasuredSlot,
} from './wfm-intraday-rules.js';

const slot = (values: Partial<MeasuredSlot>): MeasuredSlot => ({
  forecastVolume: 0,
  forecastAhtSec: 0,
  actualVolume: 0,
  handled: 0,
  actualAhtSec: 0,
  ...values,
});

test('the rest of the day follows the miss so far, held back while there is little to go on', () => {
  assert.deepEqual(reforecastFactors([]), { volume: 1, aht: 1 });
  // (5 + 10) / (2.5 + 10)
  assert.equal(reforecastFactors([slot({ forecastVolume: 2.5, actualVolume: 5 })]).volume, 1.2);
  // (220 + 10) / (190 + 10): with a morning of work the prior hardly matters
  assert.equal(reforecastFactors([slot({ forecastVolume: 190, actualVolume: 220 })]).volume, 1.15);
  assert.equal(
    reforecastFactors([slot({ forecastVolume: 10, actualVolume: 5000 })]).volume,
    REFORECAST_MAX,
  );
  assert.equal(reforecastFactors([slot({ forecastVolume: 5000 })]).volume, REFORECAST_MIN);
});

test('handle time is weighted by the contacts that ended; an interval still talking says nothing', () => {
  const factors = reforecastFactors([
    slot({ handled: 30, actualAhtSec: 260, forecastAhtSec: 200 }),
    slot({ handled: 4, actualAhtSec: 0, forecastAhtSec: 200 }),
  ]);
  // (30 × 260 + 10 × 200) / (40 × 200)
  assert.equal(factors.aht, 1.225);
});

test('spans join when they touch or overlap, and presence is away in between', () => {
  assert.deepEqual(
    mergeSpans([
      { startMs: 50, endMs: 60 },
      { startMs: 0, endMs: 10 },
      { startMs: 10, endMs: 20 },
      { startMs: 15, endMs: 18 },
      { startMs: 30, endMs: 30 },
    ]),
    [
      { startMs: 0, endMs: 20 },
      { startMs: 50, endMs: 60 },
    ],
  );
  assert.deepEqual(
    presenceOf([
      { startMs: 50, endMs: 60 },
      { startMs: 0, endMs: 20 },
    ]),
    { startMs: 0, endMs: 60, away: [{ startMs: 20, endMs: 50 }] },
  );
  assert.equal(presenceOf([]), undefined);
});

test('gaps: every shortage, a surplus only from two people for half an hour, the worst first', () => {
  const day = (nets: (number | null)[]) =>
    nets.map((net, index) => ({
      startMs: index * INTERVAL_MS,
      required: net === null ? 0 : 5,
      net: net ?? 0,
    }));
  // short 1 | even | short 2, 3 | spare 2 (once) | even | spare 3, 2 | nobody needed
  assert.deepEqual(staffingGaps(day([-1, 0, -2, -3, 2, 0, 3, 2, null])), [
    { kind: 'SHORT', startMs: 2 * INTERVAL_MS, endMs: 4 * INTERVAL_MS, net: -3, netMax: -3 },
    { kind: 'SHORT', startMs: 0, endMs: INTERVAL_MS, net: -1, netMax: -1 },
    { kind: 'OVER', startMs: 6 * INTERVAL_MS, endMs: 8 * INTERVAL_MS, net: 2, netMax: 3 },
  ]);
});
