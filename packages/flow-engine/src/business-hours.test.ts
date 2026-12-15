import assert from 'node:assert/strict';
import test from 'node:test';
import {
  businessHoursOpenState,
  isWithinBusinessHours,
  validateBusinessClosure,
  validateBusinessHours,
} from './business-hours.js';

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

// #1214: closures and the next change

const office = {
  timezone: 'Asia/Bangkok',
  weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' })),
};

test('a closure without times closes whole business days, like a holiday', () => {
  const closed = {
    ...office,
    closures: [{ startDate: '2026-12-15', endDate: '2026-12-16' }],
  };
  assert.equal(isWithinBusinessHours(closed, bangkok('2026-12-14T10:00:00')), true);
  assert.equal(isWithinBusinessHours(closed, bangkok('2026-12-15T10:00:00')), false);
  assert.equal(isWithinBusinessHours(closed, bangkok('2026-12-16T17:59:00')), false);
  assert.equal(isWithinBusinessHours(closed, bangkok('2026-12-17T09:00:00')), true);

  // the night shift that opens on the closed day stays closed after midnight; the one before it finishes
  const nights = {
    timezone: 'Asia/Bangkok',
    weekly: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '22:00', close: '02:00' })),
    closures: [{ startDate: '2026-12-15', endDate: '2026-12-15' }],
  };
  assert.equal(isWithinBusinessHours(nights, bangkok('2026-12-15T01:00:00')), true);
  assert.equal(isWithinBusinessHours(nights, bangkok('2026-12-15T23:00:00')), false);
  assert.equal(isWithinBusinessHours(nights, bangkok('2026-12-16T01:00:00')), false);
  assert.equal(isWithinBusinessHours(nights, bangkok('2026-12-16T23:00:00')), true);
});

test('a yearly closure is read by month and day, also across the new year', () => {
  const newYear = {
    timezone: 'Asia/Bangkok',
    weekly: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '08:00', close: '20:00' })),
    closures: [{ startDate: '2025-12-31', endDate: '2026-01-01', recursYearly: true }],
  };
  assert.equal(isWithinBusinessHours(newYear, bangkok('2026-12-30T12:00:00')), true);
  assert.equal(isWithinBusinessHours(newYear, bangkok('2026-12-31T12:00:00')), false);
  assert.equal(isWithinBusinessHours(newYear, bangkok('2027-01-01T12:00:00')), false);
  assert.equal(isWithinBusinessHours(newYear, bangkok('2027-01-02T12:00:00')), true);
  assert.equal(isWithinBusinessHours(newYear, bangkok('2031-01-01T12:00:00')), false);

  const songkran = {
    ...office,
    closures: [{ startDate: '2026-04-13', endDate: '2026-04-15', recursYearly: true }],
  };
  // 2027-04-13 is a Tuesday
  assert.equal(isWithinBusinessHours(songkran, bangkok('2027-04-13T10:00:00')), false);
  assert.equal(isWithinBusinessHours(songkran, bangkok('2027-04-16T10:00:00')), true);
  // without the flag the closure is for that year only
  const once = { ...office, closures: [{ startDate: '2026-04-13', endDate: '2026-04-15' }] };
  assert.equal(isWithinBusinessHours(once, bangkok('2027-04-13T10:00:00')), true);
});

test('a closure with times closes that interval over the weekly windows', () => {
  const earlyClose = {
    ...office,
    closures: [
      { startDate: '2026-12-31', endDate: '2026-12-31', startTime: '12:00', endTime: '24:00' },
    ],
  };
  assert.equal(isWithinBusinessHours(earlyClose, bangkok('2026-12-31T11:59:00')), true);
  assert.equal(isWithinBusinessHours(earlyClose, bangkok('2026-12-31T12:00:00')), false);
  assert.equal(isWithinBusinessHours(earlyClose, bangkok('2026-12-31T17:00:00')), false);

  // several days: from Tuesday 15:00 to Thursday 10:00
  const outage = {
    ...office,
    closures: [
      { startDate: '2026-12-15', endDate: '2026-12-17', startTime: '15:00', endTime: '10:00' },
    ],
  };
  assert.equal(isWithinBusinessHours(outage, bangkok('2026-12-15T14:59:00')), true);
  assert.equal(isWithinBusinessHours(outage, bangkok('2026-12-15T15:00:00')), false);
  assert.equal(isWithinBusinessHours(outage, bangkok('2026-12-16T11:00:00')), false);
  assert.equal(isWithinBusinessHours(outage, bangkok('2026-12-17T09:59:00')), false);
  assert.equal(isWithinBusinessHours(outage, bangkok('2026-12-17T10:00:00')), true);

  const yearly = {
    ...office,
    closures: [
      {
        startDate: '2025-12-31',
        endDate: '2026-01-01',
        startTime: '16:00',
        endTime: '12:00',
        recursYearly: true,
      },
    ],
  };
  // 2026-12-31 is a Thursday, 2027-01-01 a Friday
  assert.equal(isWithinBusinessHours(yearly, bangkok('2026-12-31T15:59:00')), true);
  assert.equal(isWithinBusinessHours(yearly, bangkok('2026-12-31T16:30:00')), false);
  assert.equal(isWithinBusinessHours(yearly, bangkok('2027-01-01T11:00:00')), false);
  assert.equal(isWithinBusinessHours(yearly, bangkok('2027-01-01T12:00:00')), true);
});

test('windows that overlap count as one open stretch', () => {
  const overlapping = {
    timezone: 'Asia/Bangkok',
    weekly: [
      { day: 1, open: '09:00', close: '13:00' },
      { day: 1, open: '12:00', close: '18:00' },
    ],
  };
  assert.equal(isWithinBusinessHours(overlapping, bangkok('2026-12-14T12:30:00')), true);
  assert.equal(isWithinBusinessHours(overlapping, bangkok('2026-12-14T13:30:00')), true);
  assert.deepEqual(businessHoursOpenState(overlapping, bangkok('2026-12-14T10:00:00')), {
    open: true,
    changesAt: bangkok('2026-12-14T18:00:00'),
  });
});

test('a timezone with daylight saving keeps local times across the clock change', () => {
  const newYork = {
    timezone: 'America/New_York',
    weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '17:00' })),
  };
  // Friday 2026-03-06 is still on standard time (UTC-5); Monday 2026-03-09 is on daylight time (UTC-4)
  assert.equal(isWithinBusinessHours(newYork, new Date('2026-03-06T13:59:00Z')), false);
  assert.equal(isWithinBusinessHours(newYork, new Date('2026-03-06T14:00:00Z')), true);
  assert.equal(isWithinBusinessHours(newYork, new Date('2026-03-09T12:59:00Z')), false);
  assert.equal(isWithinBusinessHours(newYork, new Date('2026-03-09T13:00:00Z')), true);
  assert.equal(isWithinBusinessHours(newYork, new Date('2026-03-09T21:00:00Z')), false);
  // closed on Friday evening: it opens on Monday 09:00 local, an hour earlier in UTC than last week
  assert.deepEqual(businessHoursOpenState(newYork, new Date('2026-03-06T23:00:00Z')), {
    open: false,
    changesAt: new Date('2026-03-09T13:00:00Z'),
  });
  // and after the clocks go back on Sunday 2026-11-01
  assert.deepEqual(businessHoursOpenState(newYork, new Date('2026-10-30T22:00:00Z')), {
    open: false,
    changesAt: new Date('2026-11-02T14:00:00Z'),
  });

  // a window that ends inside the skipped hour (02:00 → 03:00 on 2026-03-08) ends when the clock jumps
  const night = {
    timezone: 'America/New_York',
    weekly: [{ day: 6, open: '22:00', close: '02:30' }],
  };
  assert.deepEqual(businessHoursOpenState(night, new Date('2026-03-08T04:00:00Z')), {
    open: true,
    changesAt: new Date('2026-03-08T07:00:00Z'),
  });
});

test('the next change is right on the days the clock changes', () => {
  // the clocks jump 02:00 → 03:00 on Sunday 2026-03-08: Sunday's window opens at the jump
  const early = {
    timezone: 'America/New_York',
    weekly: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '02:00', close: '08:00' })),
  };
  assert.deepEqual(businessHoursOpenState(early, new Date('2026-03-07T20:00:00Z')), {
    open: false,
    changesAt: new Date('2026-03-08T07:00:00Z'),
  });
  // the clocks go back 02:00 → 01:00 on Sunday 2026-10-25: 01:45 first happens at 00:45 UTC
  const london = {
    timezone: 'Europe/London',
    weekly: [
      { day: 0, open: '01:45', close: '07:15' },
      { day: 1, open: '12:45', close: '24:00' },
    ],
  };
  assert.deepEqual(businessHoursOpenState(london, new Date('2026-10-24T03:41:00Z')), {
    open: false,
    changesAt: new Date('2026-10-25T00:45:00Z'),
  });
});

test('the next change stays quick at the limits', () => {
  // 200 closures with times, none of them near: every day still has to be looked at
  const closures = Array.from({ length: 200 }, (_, index) => ({
    startDate: `2030-01-${String((index % 28) + 1).padStart(2, '0')}`,
    endDate: `2030-01-${String((index % 28) + 1).padStart(2, '0')}`,
    startTime: `${String(index % 24).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
    endTime: '24:00',
  }));
  const always = {
    timezone: 'Asia/Bangkok',
    weekly: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '24:00' })),
    closures,
  };
  const started = performance.now();
  for (let run = 0; run < 50; run += 1)
    assert.equal(businessHoursOpenState(always, bangkok('2026-12-14T10:00:00')).changesAt, null);
  // 50 schedules on one page; the old way took seconds per schedule
  assert.ok(performance.now() - started < 2000);
});

test('the next change skips closed days and reports nothing when it never changes', () => {
  // Monday morning before opening
  assert.deepEqual(businessHoursOpenState(office, bangkok('2026-12-14T08:15:30')), {
    open: false,
    changesAt: bangkok('2026-12-14T09:00:00'),
  });
  assert.deepEqual(businessHoursOpenState(office, bangkok('2026-12-14T09:00:00')), {
    open: true,
    changesAt: bangkok('2026-12-14T18:00:00'),
  });
  // Friday evening: the next opening is Monday, and Monday and Tuesday are closed
  const closed = {
    ...office,
    closures: [{ startDate: '2026-12-21', endDate: '2026-12-22' }],
  };
  assert.deepEqual(businessHoursOpenState(closed, bangkok('2026-12-18T19:00:00')), {
    open: false,
    changesAt: bangkok('2026-12-23T09:00:00'),
  });
  // a closure with times ends the open stretch early
  const early = {
    ...office,
    closures: [
      { startDate: '2026-12-14', endDate: '2026-12-14', startTime: '15:30', endTime: '24:00' },
    ],
  };
  assert.deepEqual(businessHoursOpenState(early, bangkok('2026-12-14T10:00:00')), {
    open: true,
    changesAt: bangkok('2026-12-14T15:30:00'),
  });

  const always = {
    timezone: 'Asia/Bangkok',
    weekly: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '24:00' })),
  };
  assert.deepEqual(businessHoursOpenState(always, bangkok('2026-12-14T10:00:00')), {
    open: true,
    changesAt: null,
  });
  assert.deepEqual(
    businessHoursOpenState(
      { timezone: 'Asia/Bangkok', weekly: [] },
      bangkok('2026-12-14T10:00:00'),
    ),
    { open: false, changesAt: null },
  );
  // closed for longer than the horizon
  const longBreak = { ...office, closures: [{ startDate: '2026-12-01', endDate: '2027-06-30' }] };
  assert.deepEqual(businessHoursOpenState(longBreak, bangkok('2026-12-14T10:00:00')), {
    open: false,
    changesAt: null,
  });
});

test('validates closures', () => {
  assert.deepEqual(validateBusinessClosure({ startDate: '2026-12-31', endDate: '2027-01-01' }), []);
  assert.deepEqual(
    validateBusinessClosure({
      startDate: '2026-12-31',
      endDate: '2026-12-31',
      startTime: '12:00',
      endTime: '24:00',
      recursYearly: true,
    }),
    [],
  );
  assert.ok(validateBusinessClosure({ startDate: '2026-02-30', endDate: '2026-03-01' }).length > 0);
  assert.ok(validateBusinessClosure({ startDate: '2026-03-02', endDate: '2026-03-01' }).length > 0);
  // one time without the other, and an interval that ends before it starts
  assert.ok(
    validateBusinessClosure({ startDate: '2026-03-01', endDate: '2026-03-01', startTime: '09:00' })
      .length > 0,
  );
  assert.ok(
    validateBusinessClosure({
      startDate: '2026-03-01',
      endDate: '2026-03-01',
      startTime: '12:00',
      endTime: '12:00',
    }).length > 0,
  );
  // a yearly closure must be shorter than a year
  assert.ok(
    validateBusinessClosure({ startDate: '2026-03-01', endDate: '2027-03-01', recursYearly: true })
      .length > 0,
  );
  assert.deepEqual(
    validateBusinessClosure({ startDate: '2026-03-01', endDate: '2027-02-28', recursYearly: true }),
    [],
  );
  assert.ok(
    validateBusinessHours({ timezone: 'UTC', weekly: [], closures: [{ startDate: 'x' }] }).length >
      0,
  );
  assert.ok(validateBusinessClosure(null).length > 0);
});
