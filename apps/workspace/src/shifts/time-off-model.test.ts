import assert from 'node:assert/strict';
import test from 'node:test';
import { ShiftApiError, type TimeOffRequest } from './shift-api.js';
import {
  orderRequests,
  timeOffErrorKey,
  timeOffInput,
  type TimeOffForm,
} from './time-off-model.js';

const form = (patch: Partial<TimeOffForm> = {}): TimeOffForm => ({
  typeCode: 'ANNUAL',
  startDate: '2027-01-05',
  endDate: '2027-01-06',
  partOfDay: false,
  startLocal: '',
  endLocal: '',
  note: '',
  ...patch,
});

test('the form becomes a request, or names the first field to fix', () => {
  assert.deepEqual(timeOffInput(form({ note: '  trip ' })), {
    input: { typeCode: 'ANNUAL', startDate: '2027-01-05', endDate: '2027-01-06', note: 'trip' },
  });
  // part of a day ignores the end date and sends the times
  assert.deepEqual(
    timeOffInput(
      form({ partOfDay: true, endDate: '2027-02-01', startLocal: '13:00', endLocal: '17:00' }),
    ),
    {
      input: {
        typeCode: 'ANNUAL',
        startDate: '2027-01-05',
        endDate: '2027-01-05',
        startLocal: '13:00',
        endLocal: '17:00',
      },
    },
  );
  assert.deepEqual(timeOffInput(form({ typeCode: '' })), { problem: 'type' });
  assert.deepEqual(timeOffInput(form({ endDate: '2027-01-04' })), { problem: 'endDate' });
  assert.deepEqual(
    timeOffInput(form({ partOfDay: true, startLocal: '17:00', endLocal: '13:00' })),
    { problem: 'endLocal' },
  );
});

test('API refusals read as message keys', () => {
  assert.deepEqual(timeOffErrorKey(new ShiftApiError(409, 'TIME_OFF_OVERLAP', 'startDate')), {
    key: 'overlap',
    field: 'startDate',
  });
  assert.deepEqual(timeOffErrorKey(new ShiftApiError(400, 'TIME_OFF_TOO_FAR_BACK', 'startDate')), {
    key: 'tooFarBack',
    field: 'startDate',
  });
  assert.deepEqual(timeOffErrorKey(new ShiftApiError(409, 'VERSION_CONFLICT')), { key: 'changed' });
  assert.deepEqual(timeOffErrorKey(new Error('offline')), { key: 'failed' });
});

test('open requests come first by date, closed ones after, newest first', () => {
  const item = (id: string, startDate: string, status: TimeOffRequest['status']) =>
    ({ id, startDate, status }) as TimeOffRequest;
  assert.deepEqual(
    orderRequests([
      item('a', '2027-01-01', 'REJECTED'),
      item('b', '2027-02-01', 'APPROVED'),
      item('c', '2027-01-10', 'PENDING'),
      item('d', '2027-01-20', 'CANCELLED'),
    ]).map((entry) => entry.id),
    ['c', 'b', 'd', 'a'],
  );
});
