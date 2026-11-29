import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ADHERENCE_SETTINGS,
  matches,
  percent,
  shiftAdherence,
  type StateSpan,
} from './wfm-adherence-rules.js';

const T0 = Date.parse('2027-01-04T02:00:00Z'); // 09:00 Bangkok
const min = (value: number) => T0 + value * 60_000;
const state = (
  from: number,
  to: number,
  value: StateSpan['state'],
  reasonCode: string | null = null,
): StateSpan => ({
  state: value,
  reasonCode,
  startMs: min(from),
  endMs: min(to),
});
// 09:00–18:00 with lunch 13:00–14:00
const shift = {
  startMs: min(0),
  endMs: min(540),
  segments: [{ activity: 'LUNCH', startMs: min(240), endMs: min(300) }],
};
const none = new Map<string, string>();

test('states match activities: work states, mapped and unmapped breaks, offline only for offline work', () => {
  assert.equal(matches('WORK', state(0, 1, 'BUSY'), none), true);
  assert.equal(matches('WORK', state(0, 1, 'BREAK'), none), false);
  assert.equal(matches('LUNCH', state(0, 1, 'BREAK', 'coffee'), none), true);
  assert.equal(
    matches('LUNCH', state(0, 1, 'BREAK', 'coffee'), new Map([['coffee', 'BREAK']])),
    false,
  );
  assert.equal(
    matches('TRAINING', state(0, 1, 'BREAK', 'class'), new Map([['class', 'TRAINING']])),
    true,
  );
  assert.equal(matches('OFFLINE', state(0, 1, 'OFFLINE'), none), true);
  assert.equal(matches('LUNCH', state(0, 1, 'OFFLINE'), none), false);
  assert.equal(matches('WORK', undefined, none), false);
});

test('a perfect day is 100% adherent and conformant', () => {
  const result = shiftAdherence({
    ...shift,
    states: [
      state(0, 240, 'AVAILABLE'),
      state(240, 300, 'BREAK', 'lunch'),
      state(300, 540, 'BUSY'),
    ],
    reasonMap: none,
    settings: DEFAULT_ADHERENCE_SETTINGS,
  });
  assert.deepEqual(result, {
    scheduledSec: 32_400,
    adherentSec: 32_400,
    workedSec: 32_400,
    exceptions: [],
  });
});

test('late by less than the grace period is forgiven; later than that is not', () => {
  const late = (minutes: number) =>
    shiftAdherence({
      ...shift,
      states: [
        state(minutes, 240, 'AVAILABLE'),
        state(240, 300, 'BREAK'),
        state(300, 540, 'AVAILABLE'),
      ],
      reasonMap: none,
      settings: DEFAULT_ADHERENCE_SETTINGS,
    });
  assert.equal(late(2).adherentSec, 32_400);
  // 10 minutes late: the first 3 minutes are grace, 7 minutes count against adherence
  assert.equal(late(10).adherentSec, 32_400 - 7 * 60);
  // a 7-minute stretch is above the 5-minute exception threshold
  assert.deepEqual(
    late(10).exceptions.map((item) => [
      item.expectedActivity,
      item.actualState,
      (item.endMs - item.startMs) / 60_000,
    ]),
    [['WORK', null, 7]],
  );
});

test('staying on lunch too long is out of adherence; signed-in time still counts for conformance', () => {
  const result = shiftAdherence({
    ...shift,
    states: [
      state(0, 240, 'AVAILABLE'),
      state(240, 330, 'BREAK', 'lunch'),
      state(330, 560, 'AVAILABLE'),
    ],
    reasonMap: none,
    settings: { graceSec: 0, exceptionMinSec: 300 },
  });
  assert.equal(result.adherentSec, 32_400 - 30 * 60);
  // 20 minutes after the shift are inside the conformance window
  assert.equal(result.workedSec, 32_400 + 20 * 60);
  assert.equal(result.exceptions[0]?.actualState, 'BREAK');
  assert.equal(percent(result.adherentSec, result.scheduledSec), 94.4);
  assert.equal(percent(1, 0), null);
});

test('time not signed in at all is missed and offline does not count as worked', () => {
  const result = shiftAdherence({
    ...shift,
    states: [state(0, 120, 'AVAILABLE'), state(120, 540, 'OFFLINE')],
    reasonMap: none,
    settings: DEFAULT_ADHERENCE_SETTINGS,
  });
  assert.equal(result.workedSec, 120 * 60);
  // everything after 2 hours is out, minus grace around the lunch boundaries and the shift end
  assert.ok(result.adherentSec < 32_400 / 2);
  assert.ok(result.exceptions.length >= 1);
});

test('a day with no sign-in at all is 0%: grace only covers being a little early or late', () => {
  const result = shiftAdherence({
    ...shift,
    states: [],
    reasonMap: none,
    settings: DEFAULT_ADHERENCE_SETTINGS,
  });
  assert.deepEqual([result.adherentSec, result.workedSec], [0, 0]);
});

test('approved time off inside a shift is neither planned nor missed', () => {
  // off from 14:00 to the end of the shift, signed in the morning only
  const result = shiftAdherence({
    ...shift,
    states: [state(0, 240, 'AVAILABLE'), state(240, 300, 'BREAK')],
    reasonMap: none,
    settings: DEFAULT_ADHERENCE_SETTINGS,
    excluded: [{ startMs: min(300), endMs: min(540) }],
  });
  assert.deepEqual(
    [result.scheduledSec, result.adherentSec, result.exceptions.length],
    [300 * 60, 300 * 60, 0],
  );
  // a whole day off leaves nothing planned
  const off = shiftAdherence({
    ...shift,
    states: [],
    reasonMap: none,
    settings: DEFAULT_ADHERENCE_SETTINGS,
    excluded: [{ startMs: min(-60), endMs: min(600) }],
  });
  assert.deepEqual(
    [off.scheduledSec, off.adherentSec, percent(off.adherentSec, off.scheduledSec)],
    [0, 0, null],
  );
});
