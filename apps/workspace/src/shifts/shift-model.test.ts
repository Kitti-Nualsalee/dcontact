import assert from 'node:assert/strict';
import test from 'node:test';
import type { MyShift } from './shift-api.js';
import {
  activityKey,
  dateIn,
  lengthOf,
  mondayOf,
  relativeDay,
  shiftWeeks,
  siteClockDiffers,
} from './shift-model.js';

function shift(id: string, startUtc: string, hours = 9, timezone = 'Asia/Bangkok'): MyShift {
  return {
    id,
    siteId: 'site-1',
    siteName: 'HQ',
    timezone,
    dateLocal: startUtc.slice(0, 10),
    startUtc,
    endUtc: new Date(Date.parse(startUtc) + hours * 3_600_000).toISOString(),
    templateCode: 'D1',
    segments: [],
  };
}

test('a shift belongs to the day and week it starts on in the viewer zone', () => {
  // 22:00 Sunday in Bangkok is still Sunday there, but Monday is already the next week
  const sunday = shift('s1', '2027-01-10T15:00:00Z');
  const monday = shift('s2', '2027-01-11T02:00:00Z');
  const weeks = shiftWeeks([monday, sunday], Date.parse('2027-01-01T00:00:00Z'), 'Asia/Bangkok');
  assert.deepEqual(
    weeks.map((week) => [
      week.monday,
      week.sunday,
      week.rows.map((row) => [row.shift.id, row.date]),
    ]),
    [
      ['2027-01-04', '2027-01-10', [['s1', '2027-01-10']]],
      ['2027-01-11', '2027-01-17', [['s2', '2027-01-11']]],
    ],
  );
  // the same Sunday night seen from London starts on Sunday afternoon
  assert.equal(dateIn('Europe/London', sunday.startUtc), '2027-01-10');
  assert.equal(mondayOf('2027-01-04'), '2027-01-04');
  assert.equal(mondayOf('2027-01-03'), '2026-12-28');
});

test('the shift under way is now, the first one ahead is next', () => {
  const items = [
    shift('a', '2027-01-04T02:00:00Z'),
    shift('b', '2027-01-05T02:00:00Z'),
    shift('c', '2027-01-06T02:00:00Z'),
  ];
  const phases = (now: string) =>
    shiftWeeks(items, Date.parse(now), 'Asia/Bangkok')
      .flatMap((week) => week.rows)
      .map((row) => row.phase);
  assert.deepEqual(phases('2027-01-04T05:00:00Z'), ['now', 'next', 'later']);
  assert.deepEqual(phases('2027-01-04T12:00:00Z'), ['ended', 'next', 'later']);
  assert.deepEqual(phases('2027-01-01T00:00:00Z'), ['next', 'later', 'later']);
});

test('the site clock is called out only when it reads differently', () => {
  assert.equal(siteClockDiffers(shift('a', '2027-01-04T02:00:00Z'), 'Asia/Bangkok'), false);
  // Jakarta shares the Bangkok offset
  assert.equal(siteClockDiffers(shift('a', '2027-01-04T02:00:00Z'), 'Asia/Jakarta'), false);
  assert.equal(siteClockDiffers(shift('a', '2027-01-04T02:00:00Z'), 'Asia/Singapore'), true);
  // London and UTC agree in winter, not in summer
  const london = (at: string) => shift('l', at, 9, 'Europe/London');
  assert.equal(siteClockDiffers(london('2027-01-04T09:00:00Z'), 'UTC'), false);
  assert.equal(siteClockDiffers(london('2027-07-05T08:00:00Z'), 'UTC'), true);
  assert.equal(siteClockDiffers(shift('x', '2027-01-04T02:00:00Z', 9, 'Mars/Base'), 'UTC'), false);
});

test('length, activity and relative day', () => {
  assert.deepEqual(lengthOf('2027-03-27T22:00:00Z', '2027-03-28T05:00:00Z'), {
    hours: 7,
    minutes: 0,
  });
  assert.deepEqual(lengthOf('2027-01-04T02:00:00Z', '2027-01-04T06:30:00Z'), {
    hours: 4,
    minutes: 30,
  });
  assert.equal(activityKey('LUNCH'), 'shifts.activity.LUNCH');
  assert.equal(activityKey('COACHING'), null);
  const now = Date.parse('2027-01-04T18:00:00Z'); // 01:00 on 5 Jan in Bangkok
  assert.equal(relativeDay('2027-01-05', now, 'Asia/Bangkok'), 'today');
  assert.equal(relativeDay('2027-01-06', now, 'Asia/Bangkok'), 'tomorrow');
  assert.equal(relativeDay('2027-01-04', now, 'Asia/Bangkok'), null);
});
