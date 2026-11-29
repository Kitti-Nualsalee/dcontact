import assert from 'node:assert/strict';
import test from 'node:test';
import { WfmApiError, type Assignment } from './wfm/api.js';
import {
  adherenceByPerson,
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
} from './wfm/model.js';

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
