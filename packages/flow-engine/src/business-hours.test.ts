import assert from 'node:assert/strict';
import test from 'node:test';
import { isWithinBusinessHours, validateBusinessHours } from './business-hours.js';

// 2026-12-14 is a Monday
const bangkok = (local: string) => new Date(`${local}+07:00`);

test('weekday window in the schedule timezone', () => {
  const schedule = {
    timezone: 'Asia/Bangkok',
    weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' })),
  };
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-14T09:00:00')), true);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-14T17:59:00')), true);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-14T18:00:00')), false);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-14T08:59:00')), false);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-13T10:00:00')), false); // Sunday
  // 02:30 UTC = 09:30 Bangkok
  assert.equal(isWithinBusinessHours(schedule, new Date('2026-12-14T02:30:00Z')), true);
});

test('overnight windows belong to the day they open', () => {
  const schedule = {
    timezone: 'Asia/Bangkok',
    weekly: [{ day: 5, open: '22:00', close: '02:00' }],
  };
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-18T23:00:00')), true); // Friday
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-19T01:30:00')), true); // Saturday early
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-19T02:00:00')), false);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-19T23:00:00')), false);
  const holiday = { ...schedule, holidays: ['2026-12-18'] };
  assert.equal(isWithinBusinessHours(holiday, bangkok('2026-12-19T01:30:00')), false);
});

test('24:00 closes at midnight and holidays close the whole day', () => {
  const schedule = {
    timezone: 'Asia/Bangkok',
    weekly: [{ day: 1, open: '00:00', close: '24:00' }],
    holidays: ['2026-12-21'],
  };
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-14T23:59:00')), true);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-15T00:00:00')), false);
  assert.equal(isWithinBusinessHours(schedule, bangkok('2026-12-21T12:00:00')), false);
});

test('validates the stored shape', () => {
  assert.deepEqual(
    validateBusinessHours({
      timezone: 'Asia/Bangkok',
      weekly: [{ day: 1, open: '09:00', close: '18:00' }],
    }),
    [],
  );
  assert.ok(validateBusinessHours({ timezone: 'Mars/Base', weekly: [] }).length > 0);
  assert.ok(
    validateBusinessHours({ timezone: 'UTC', weekly: [{ day: 7, open: '9:00', close: '18:00' }] })
      .length >= 2,
  );
  assert.ok(
    validateBusinessHours({ timezone: 'UTC', weekly: [], holidays: ['14/12/2026'] }).length > 0,
  );
  assert.ok(validateBusinessHours(null).length > 0);
});
