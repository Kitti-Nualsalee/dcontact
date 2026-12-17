import assert from 'node:assert/strict';
import test from 'node:test';
import { WfmApiError, type Assignment, type BoardRow } from './api.js';
import {
  adherenceByPerson,
  barGeometry,
  boardPage,
  filterBoardRows,
  hoursDraft,
  hoursPayload,
  hourTicks,
  liveOutSec,
  outDurationText,
  pctBand,
  reasonName,
  timelineWindow,
  zonedToUtcIso,
  assignmentGrid,
  cellKey,
  hoursText,
  isIanaTimezone,
  pendingList,
  periodDays,
  shiftBand,
  timeOffOn,
  shiftWindow,
  violationsByCell,
  weekday,
  wfmErrorKey,
  withChange,
} from './model.js';

const assignment = (userId: string, dateLocal: string, templateId = 't-day'): Assignment => ({
  userId,
  dateLocal,
  templateId,
  templateCode: 'D1',
  startLocal: '09:00',
  durationMin: 540,
  segments: [],
});

test('a period lists every date and knows its weekdays', () => {
  assert.deepEqual(periodDays('2027-02-27', '2027-03-02'), [
    '2027-02-27',
    '2027-02-28',
    '2027-03-01',
    '2027-03-02',
  ]);
  assert.equal(weekday('2027-01-04'), 0);
  assert.equal(weekday('2027-01-10'), 6);
});

test('daily violations mark their cell, weekly ones every assigned day of that week', () => {
  const assignments = ['04', '05', '06', '11'].map((day) => assignment('a', `2027-01-${day}`));
  const cells = violationsByCell({
    assignments,
    violations: [
      {
        code: 'MIN_REST_BETWEEN_SHIFTS',
        userId: 'a',
        dateLocal: '2027-01-05',
        limit: 11,
        actual: 2,
      },
      { code: 'MAX_HOURS_PER_WEEK', userId: 'a', dateLocal: '2027-01-04', limit: 16, actual: 24 },
    ],
  });
  assert.deepEqual(
    [...cells].map(([key, list]) => [key, list.map((item) => item.code)]),
    [
      [cellKey('a', '2027-01-05'), ['MIN_REST_BETWEEN_SHIFTS', 'MAX_HOURS_PER_WEEK']],
      [cellKey('a', '2027-01-04'), ['MAX_HOURS_PER_WEEK']],
      [cellKey('a', '2027-01-06'), ['MAX_HOURS_PER_WEEK']],
    ],
  );
});

test('an edit that restores the saved cell is dropped from the pending changes', () => {
  const saved = assignmentGrid([assignment('a', '2027-01-04')]);
  const key = cellKey('a', '2027-01-04');
  let pending = withChange(new Map(), saved, key, null);
  assert.deepEqual(pendingList(pending), [
    { userId: 'a', dateLocal: '2027-01-04', templateId: null },
  ]);
  pending = withChange(pending, saved, key, 't-day');
  assert.equal(pending.size, 0);
  pending = withChange(pending, saved, cellKey('b', '2027-01-04'), null);
  assert.equal(pending.size, 0);
});

test('shift window marks an end past midnight', () => {
  assert.equal(shiftWindow('09:00', 540), '09:00–18:00');
  assert.equal(shiftWindow('22:00', 540), '22:00–07:00 +1');
  assert.equal(shiftWindow('00:00', 1440), '00:00–00:00 +1');
  assert.equal(hoursText(540), '9');
  assert.equal(hoursText(450), '7.5');
});

test('API refusals read as a message key and point at the field', () => {
  assert.deepEqual(wfmErrorKey(new WfmApiError(409, 'NAME_TAKEN', 'name')), {
    key: 'nameTaken',
    field: 'name',
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(400, 'INVALID_INPUT', 'timezone')), {
    key: 'invalidTimezone',
    field: 'timezone',
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(409, 'VERSION_CONFLICT')), { key: 'changed' });
  assert.deepEqual(wfmErrorKey(new WfmApiError(403)), { key: 'forbidden' });
  assert.deepEqual(wfmErrorKey(new WfmApiError(503, 'WFM_REQUEST_FAILED')), { key: 'failed' });
  assert.deepEqual(wfmErrorKey(new Error('network')), { key: 'failed' });
});

test('time zones: IANA ids only', () => {
  assert.equal(isIanaTimezone('Asia/Bangkok'), true);
  assert.equal(isIanaTimezone('UTC'), true);
  assert.equal(isIanaTimezone('+07:00'), false);
  assert.equal(isIanaTimezone('Asia/Nowhere'), false);
});

test('the colour family follows the start time', () => {
  assert.deepEqual(
    ['05:00', '09:59', '10:00', '13:00', '17:59', '18:00', '22:00', '04:59'].map(shiftBand),
    ['day', 'day', 'mid', 'eve', 'eve', 'night', 'night', 'night'],
  );
});

test('approved time off is found by person and date', () => {
  const off = [{ userId: 'a', startDate: '2027-01-05', endDate: '2027-01-06', typeCode: 'ANNUAL' }];
  assert.equal(timeOffOn(off, 'a', '2027-01-04'), undefined);
  assert.equal(timeOffOn(off, 'a', '2027-01-06')?.typeCode, 'ANNUAL');
  assert.equal(timeOffOn(off, 'b', '2027-01-05'), undefined);
});

test('adherence per person is weighted by planned time and lists the lowest first', () => {
  const day = (userId: string, scheduledSec: number, adherentSec: number) => ({
    userId,
    userName: userId,
    scheduledSec,
    adherentSec,
    workedSec: scheduledSec,
  });
  const people = adherenceByPerson([
    day('a', 3600, 3600),
    day('a', 32400, 16200),
    day('b', 32400, 32400),
  ]);
  assert.deepEqual(
    people.map((person) => [person.userId, person.adherencePct, person.days]),
    [
      ['a', 55, 2],
      ['b', 100, 1],
    ],
  );
});

const boardRow = (patch: Partial<BoardRow>): BoardRow => ({
  userId: 'u1',
  userName: 'A',
  teamId: null,
  state: 'AVAILABLE',
  stateSince: null,
  reasonCode: null,
  reasonLabel: null,
  scheduledActivity: 'WORK',
  shift: {
    startUtc: '2027-01-04T02:00:00Z',
    endUtc: '2027-01-04T11:00:00Z',
    siteId: 's',
    dateLocal: '2027-01-04',
  },
  inAdherence: true,
  outSince: null,
  outSec: 0,
  scheduledSecToday: 0,
  adherentSecToday: 0,
  adherencePctToday: null,
  computedAt: '2027-01-04T05:00:00Z',
  ...patch,
});

test('how long someone has been out reads as mm:ss, then h:mm:ss', () => {
  assert.equal(outDurationText(0), '00:00');
  assert.equal(outDurationText(75), '01:15');
  assert.equal(outDurationText(3600), '1:00:00');
  assert.equal(outDurationText(-5), '00:00');
  const out = boardRow({ inAdherence: false, outSince: '2027-01-04T05:00:00Z' });
  assert.equal(liveOutSec(out, Date.parse('2027-01-04T05:02:30Z')), 150);
  assert.equal(liveOutSec(boardRow({}), Date.parse('2027-01-04T05:02:30Z')), 0);
});

test('a percentage is good, fair or low by the tenant thresholds', () => {
  const settings = { goodPct: 90, fairPct: 80 };
  assert.equal(pctBand(95, settings), 'good');
  assert.equal(pctBand(90, settings), 'good');
  assert.equal(pctBand(85, settings), 'fair');
  assert.equal(pctBand(79.9, settings), 'low');
  assert.equal(pctBand(null, settings), 'none');
});

test('the board pages by 50 and filters without reordering', () => {
  const rows = Array.from({ length: 120 }, (_, index) => index);
  assert.equal(boardPage(rows, 1).rows.length, 50);
  assert.equal(boardPage(rows, 3).rows.length, 20);
  assert.equal(boardPage(rows, 9).page, 3);
  assert.equal(boardPage([], 1).pages, 1);
  const people = [
    boardRow({ userId: 'a', inAdherence: false, outSince: '2027-01-04T05:00:00Z' }),
    boardRow({ userId: 'b' }),
    boardRow({ userId: 'c', scheduledActivity: null, state: 'BUSY' }),
    boardRow({ userId: 'd', scheduledActivity: null, state: null, inAdherence: false }),
  ];
  assert.deepEqual(
    filterBoardRows(people, 'OUT').map((row) => row.userId),
    ['a'],
  );
  assert.deepEqual(
    filterBoardRows(people, 'IN').map((row) => row.userId),
    ['b'],
  );
  assert.deepEqual(
    filterBoardRows(people, 'OFF_SCHEDULE').map((row) => row.userId),
    ['c'],
  );
  assert.deepEqual(
    filterBoardRows(people, 'BUSY').map((row) => row.userId),
    ['c'],
  );
  assert.deepEqual(
    filterBoardRows(people, 'NONE').map((row) => row.userId),
    ['d'],
  );
  assert.equal(filterBoardRows(people, 'ALL').length, 4);
});

test('timeline bars sit inside the hours of the day', () => {
  const hour = 3_600_000;
  const start = Date.parse('2027-01-04T02:00:00Z');
  const view = {
    shifts: [
      {
        instanceId: 'i',
        startUtc: '2027-01-04T02:30:00Z',
        endUtc: '2027-01-04T11:00:00Z',
        templateCode: 'D',
        segments: [],
      },
    ],
    states: [
      {
        state: 'AVAILABLE' as const,
        reasonCode: null,
        reasonLabel: null,
        startUtc: '2027-01-04T02:40:00Z',
        endUtc: null,
      },
    ],
  };
  const window = timelineWindow(view, Date.parse('2027-01-04T05:10:00Z'));
  assert.deepEqual(window, { startMs: start, endMs: Date.parse('2027-01-04T11:00:00Z') });
  assert.equal(timelineWindow({ shifts: [], states: [] }, 0), null);
  const geometry = barGeometry(
    { startMs: start + hour, endMs: start + 3 * hour },
    start,
    start + 8 * hour,
  );
  assert.deepEqual(geometry, { left: 12.5, width: 25 });
  assert.equal(
    barGeometry({ startMs: start - 2 * hour, endMs: start - hour }, start, start + hour),
    null,
  );
  assert.deepEqual(
    barGeometry({ startMs: start - hour, endMs: start + hour }, start, start + 2 * hour),
    {
      left: 0,
      width: 50,
    },
  );
  assert.ok(hourTicks(start, start + 40 * hour, 12).length <= 12);
});

test('a wall clock time in a site zone becomes an instant', () => {
  assert.equal(zonedToUtcIso('2027-01-04T09:30', 'Asia/Bangkok'), '2027-01-04T02:30:00.000Z');
  assert.equal(zonedToUtcIso('2027-01-04T09:30', null), '2027-01-04T09:30:00.000Z');
  assert.equal(zonedToUtcIso('2027-07-01T09:00', 'America/New_York'), '2027-07-01T13:00:00.000Z');
  assert.equal(zonedToUtcIso('2027-01-04', 'UTC'), null);
  assert.equal(zonedToUtcIso('2027-02-30T09:00', 'UTC'), null);
});

test('opening hours: seven rows, only open days are sent, bad times point at the row', () => {
  const rows = hoursDraft([{ weekday: 1, openLocal: '09:00', closeLocal: '24:00' }]);
  assert.equal(rows.length, 7);
  assert.equal(rows[1]?.open, true);
  assert.equal(rows[0]?.open, false);
  assert.deepEqual(hoursPayload(rows), {
    ok: true,
    hours: [{ weekday: 1, openLocal: '09:00', closeLocal: '24:00' }],
  });
  const bad = rows.map((row) =>
    row.weekday === 3 ? { ...row, open: true, closeLocal: '07:00' } : row,
  );
  assert.deepEqual(hoursPayload(bad), { ok: false, index: 3, field: 'closeLocal' });
  const worse = rows.map((row) =>
    row.weekday === 2 ? { ...row, open: true, openLocal: '8:00' } : row,
  );
  assert.deepEqual(hoursPayload(worse), { ok: false, index: 2, field: 'openLocal' });
});

test('a bad colour or a fair level above good points at its own words', () => {
  assert.deepEqual(wfmErrorKey(new WfmApiError(400, 'INVALID_INPUT', 'color')), {
    key: 'invalidColor',
    field: 'color',
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(400, 'INVALID_INPUT', 'fairPct')), {
    key: 'fairAboveGood',
    field: 'fairPct',
  });
});

test('the new refusals of planning groups and exceptions read in plain words', () => {
  assert.deepEqual(wfmErrorKey(new WfmApiError(409, 'QUEUE_IN_OTHER_GROUP', 'queueIds')), {
    key: 'queueInOtherGroup',
    field: 'queueIds',
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(409, 'PRIMARY_GROUP_OVERLAP')), {
    key: 'primaryOverlap',
    field: undefined,
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(409, 'ACTIVITY_TYPE_BUILT_IN')), {
    key: 'builtInType',
    field: undefined,
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(404, 'PLANNING_GROUP_NOT_FOUND')), {
    key: 'notFound',
    field: undefined,
  });
  assert.deepEqual(wfmErrorKey(new WfmApiError(400, 'EXCEPTION_OUTSIDE_SHIFT')), {
    key: 'exceptionOutsideShift',
    field: undefined,
  });
});

test('a Not Ready reason reads in the language of the page', () => {
  const label = { th: 'Coaching (th)', en: 'Coaching' };
  assert.equal(reasonName(label, 'th'), 'Coaching (th)');
  assert.equal(reasonName(label, 'en'), 'Coaching');
});
