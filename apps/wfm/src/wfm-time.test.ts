import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDays,
  isIanaTimezone,
  isLocalDate,
  localDateAt,
  wallClockToUtc,
  weekStart,
} from './wfm-time.js';

const iso = (date: Date) => date.toISOString();

test('accepts IANA zone ids and refuses offsets and abbreviations', () => {
  assert.equal(isIanaTimezone('Asia/Bangkok'), true);
  assert.equal(isIanaTimezone('America/Argentina/Buenos_Aires'), true);
  assert.equal(isIanaTimezone('UTC'), true);
  for (const value of ['+07:00', 'GMT+7', 'ICT', 'Asia/Nowhere', '', 7, null]) {
    assert.equal(isIanaTimezone(value), false, String(value));
  }
});

test('refuses calendar dates that do not exist', () => {
  assert.equal(isLocalDate('2028-02-29'), true);
  assert.equal(isLocalDate('2027-02-29'), false);
  assert.equal(isLocalDate('2027-13-01'), false);
  assert.equal(isLocalDate('2027-1-1'), false);
});

test('converts a wall clock reading with the zone rules of that date', () => {
  assert.equal(
    iso(wallClockToUtc('Asia/Bangkok', '2027-01-04', 9 * 60)),
    '2027-01-04T02:00:00.000Z',
  );
  // London: winter is UTC+0, summer is UTC+1
  assert.equal(
    iso(wallClockToUtc('Europe/London', '2027-01-04', 9 * 60)),
    '2027-01-04T09:00:00.000Z',
  );
  assert.equal(
    iso(wallClockToUtc('Europe/London', '2027-07-05', 9 * 60)),
    '2027-07-05T08:00:00.000Z',
  );
});

test('a night shift keeps its wall clock end across both clock changes', () => {
  // 28 Mar 2027: London clocks go forward at 01:00, the night has 23 hours
  const springStart = wallClockToUtc('Europe/London', '2027-03-27', 22 * 60);
  const springEnd = wallClockToUtc('Europe/London', '2027-03-27', 22 * 60 + 8 * 60);
  assert.equal(iso(springStart), '2027-03-27T22:00:00.000Z');
  assert.equal(iso(springEnd), '2027-03-28T05:00:00.000Z');
  assert.equal((springEnd.getTime() - springStart.getTime()) / 3_600_000, 7);
  // 31 Oct 2027: clocks go back at 02:00, the night has 25 hours
  const autumnStart = wallClockToUtc('Europe/London', '2027-10-30', 22 * 60);
  const autumnEnd = wallClockToUtc('Europe/London', '2027-10-30', 22 * 60 + 8 * 60);
  assert.equal(iso(autumnEnd), '2027-10-31T06:00:00.000Z');
  assert.equal((autumnEnd.getTime() - autumnStart.getTime()) / 3_600_000, 9);
});

test('a reading inside the gap maps to the moment the clocks moved and a repeated reading takes its first occurrence', () => {
  // 01:00–02:00 does not exist on 28 Mar 2027 in London: the clocks move at 01:00Z
  assert.equal(iso(wallClockToUtc('Europe/London', '2027-03-28', 60)), '2027-03-28T01:00:00.000Z');
  assert.equal(iso(wallClockToUtc('Europe/London', '2027-03-28', 90)), '2027-03-28T01:00:00.000Z');
  assert.equal(iso(wallClockToUtc('Europe/London', '2027-03-28', 120)), '2027-03-28T01:00:00.000Z');
  // 01:30 happens twice on 31 Oct 2027; the first one is still summer time
  assert.equal(iso(wallClockToUtc('Europe/London', '2027-10-31', 90)), '2027-10-31T00:30:00.000Z');
});

test('the conversion never runs backwards through a whole clock-change night', () => {
  for (const [zone, date] of [
    ['America/New_York', '2026-03-08'],
    ['America/New_York', '2026-11-01'],
    ['Europe/London', '2027-03-28'],
    ['Australia/Lord_Howe', '2026-10-04'],
  ] as const) {
    let previous = -Infinity;
    for (let minute = -120; minute <= 1560; minute += 15) {
      const at = wallClockToUtc(zone, date, minute).getTime();
      assert.ok(at >= previous, `${zone} ${date} minute ${minute}`);
      previous = at;
    }
  }
});

test('calendar helpers do not depend on the host timezone', () => {
  assert.equal(addDays('2027-02-27', 2), '2027-03-01');
  assert.equal(weekStart('2027-01-04'), '2027-01-04');
  assert.equal(weekStart('2027-01-10'), '2027-01-04');
  assert.equal(weekStart('2027-01-11'), '2027-01-11');
  assert.equal(localDateAt('Asia/Bangkok', new Date('2027-01-04T18:30:00Z')), '2027-01-05');
});
