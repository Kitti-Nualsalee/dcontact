import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_ADHERENCE_SETTINGS, type StateSpan } from './wfm-adherence-rules.js';
import { liveRow, type LiveShift } from './wfm-rta-rules.js';

/** #1202 one agent's live row: a 09:00-18:00 shift with lunch 13:00-14:00, times as minutes from 09:00 */
const T0 = Date.UTC(2027, 0, 4, 2, 0, 0); // 09:00 Bangkok
const minute = (minutes: number) => T0 + minutes * 60_000;
const shift: LiveShift = {
  instanceId: 'shift-1',
  siteId: 'site-1',
  dateLocal: '2027-01-04',
  startMs: minute(0),
  endMs: minute(540),
  segments: [{ activity: 'LUNCH', startMs: minute(240), endMs: minute(300) }],
};
const span = (from: number, to: number, state: StateSpan['state'], reasonCode?: string) => ({
  state,
  reasonCode: reasonCode ?? null,
  startMs: minute(from),
  endMs: minute(to),
});
const settings = DEFAULT_ADHERENCE_SETTINGS;
const reasonMap = new Map([['LUNCH', 'LUNCH']]);

test('working as planned: in adherence, today so far fully adherent', () => {
  const row = liveRow({
    nowMs: minute(120),
    shifts: [shift],
    states: [span(-5, 120, 'AVAILABLE')],
    reasonMap,
    settings,
  });
  assert.equal(row.inAdherence, true);
  assert.equal(row.outSinceMs, null);
  assert.equal(row.scheduledActivity, 'WORK');
  assert.equal(row.state, 'AVAILABLE');
  assert.equal(row.stateSinceMs, minute(-5));
  assert.equal(row.scheduledSecToday, 120 * 60);
  assert.equal(row.adherentSecToday, 120 * 60);
  assert.equal(row.shift?.instanceId, 'shift-1');
});

test('a break where work is planned: out since the break began, past the grace window', () => {
  const row = liveRow({
    nowMs: minute(100),
    shifts: [shift],
    states: [span(0, 60, 'AVAILABLE'), span(60, 100, 'BREAK', 'COFFEE')],
    reasonMap,
    settings,
  });
  assert.equal(row.inAdherence, false);
  assert.equal(row.outSinceMs, minute(60));
  assert.equal(row.scheduledActivity, 'WORK');
  assert.equal(row.state, 'BREAK');
  assert.equal(row.reasonCode, 'COFFEE');
  assert.equal(row.adherentSecToday, 60 * 60);
});

test('a state that starts at this very moment replaces the one it ends', () => {
  const row = liveRow({
    nowMs: minute(100),
    shifts: [shift],
    states: [span(0, 100, 'AVAILABLE'), span(100, 100, 'BUSY')],
    reasonMap,
    settings,
  });
  assert.equal(row.state, 'BUSY');
  assert.equal(row.stateSinceMs, minute(100));
});

test('late for the shift: out since the shift started, counted from the start not from the tick', () => {
  const row = liveRow({ nowMs: minute(20), shifts: [shift], states: [], reasonMap, settings });
  assert.equal(row.inAdherence, false);
  assert.equal(row.outSinceMs, minute(0));
  assert.equal(row.state, null);
  assert.equal(row.scheduledSecToday, 20 * 60);
  assert.equal(row.adherentSecToday, 0);
});

test('a little late is forgiven by grace once signed in', () => {
  const row = liveRow({
    nowMs: minute(10),
    shifts: [shift],
    states: [span(2, 10, 'AVAILABLE')],
    reasonMap,
    settings,
  });
  assert.equal(row.inAdherence, true);
  assert.equal(row.adherentSecToday, 10 * 60);
});

test('lunch on time counts as adherent; lunch running long is out since the planned end', () => {
  const onTime = liveRow({
    nowMs: minute(280),
    shifts: [shift],
    states: [span(0, 240, 'AVAILABLE'), span(240, 280, 'BREAK', 'LUNCH')],
    reasonMap,
    settings,
  });
  assert.equal(onTime.inAdherence, true);
  assert.equal(onTime.scheduledActivity, 'LUNCH');
  const long = liveRow({
    nowMs: minute(320),
    shifts: [shift],
    states: [span(0, 240, 'AVAILABLE'), span(240, 320, 'BREAK', 'LUNCH')],
    reasonMap,
    settings,
  });
  assert.equal(long.inAdherence, false);
  // grace forgives the first three minutes after the planned end
  assert.equal(long.outSinceMs, minute(303));
});

test('an excused stretch is neither out nor planned', () => {
  const row = liveRow({
    nowMs: minute(100),
    shifts: [shift],
    states: [span(0, 60, 'AVAILABLE')],
    reasonMap,
    settings,
    excluded: [{ startMs: minute(60), endMs: minute(120) }],
  });
  assert.equal(row.inAdherence, true);
  assert.equal(row.scheduledSecToday, 60 * 60);
  assert.equal(row.adherentSecToday, 60 * 60);
});

test('before the shift: nothing expected, the next shift is shown; after it: today is complete', () => {
  const before = liveRow({
    nowMs: minute(-60),
    shifts: [shift],
    states: [span(-90, -60, 'AVAILABLE')],
    reasonMap,
    settings,
  });
  assert.equal(before.inAdherence, true);
  assert.equal(before.scheduledActivity, null);
  assert.equal(before.shift?.instanceId, 'shift-1');
  assert.equal(before.scheduledSecToday, 0);
  const after = liveRow({
    nowMs: minute(600),
    shifts: [shift],
    states: [span(0, 240, 'AVAILABLE'), span(240, 300, 'BREAK', 'LUNCH'), span(300, 540, 'BUSY')],
    reasonMap,
    settings,
  });
  assert.equal(after.inAdherence, true);
  assert.equal(after.scheduledActivity, null);
  assert.equal(after.shift, null);
  assert.equal(after.scheduledSecToday, 540 * 60);
  assert.equal(after.adherentSecToday, 540 * 60);
});

test('no shift at all: signed in or not, nothing is expected', () => {
  const row = liveRow({
    nowMs: minute(100),
    shifts: [],
    states: [span(0, 100, 'AVAILABLE')],
    reasonMap,
    settings,
  });
  assert.deepEqual(
    [row.inAdherence, row.scheduledActivity, row.shift, row.scheduledSecToday],
    [true, null, null, 0],
  );
});
