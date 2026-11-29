import assert from 'node:assert/strict';
import test from 'node:test';
import { planShift, timeOffViolations } from './wfm-rules.js';
import { TimeOffInputError, parseSpan, spanInstants, spansOverlap } from './wfm-time-off-rules.js';

const iso = (ms: number) => new Date(ms).toISOString();

function field(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof TimeOffInputError);
    return error.field;
  }
  return assert.fail('expected an input error');
}

test('a request is whole days or part of one day', () => {
  assert.deepEqual(parseSpan({ startDate: '2027-01-04', endDate: '2027-01-06' }), {
    startDate: '2027-01-04',
    endDate: '2027-01-06',
    startLocal: null,
    endLocal: null,
  });
  assert.deepEqual(
    parseSpan({
      startDate: '2027-01-04',
      endDate: '2027-01-04',
      startLocal: '13:00',
      endLocal: '17:00',
    }),
    { startDate: '2027-01-04', endDate: '2027-01-04', startLocal: '13:00', endLocal: '17:00' },
  );
  assert.equal(
    field(() => parseSpan({ startDate: '2027-01-06', endDate: '2027-01-04' })),
    'endDate',
  );
  assert.equal(
    field(() => parseSpan({ startDate: '2027-01-01', endDate: '2027-03-15' })),
    'endDate',
  );
  assert.equal(
    field(() =>
      parseSpan({
        startDate: '2027-01-04',
        endDate: '2027-01-05',
        startLocal: '13:00',
        endLocal: '17:00',
      }),
    ),
    'endDate',
  );
  assert.equal(
    field(() => parseSpan({ startDate: '2027-01-04', endDate: '2027-01-04', startLocal: '13:00' })),
    'endLocal',
  );
  assert.equal(
    field(() =>
      parseSpan({
        startDate: '2027-01-04',
        endDate: '2027-01-04',
        startLocal: '17:00',
        endLocal: '13:00',
      }),
    ),
    'endLocal',
  );
  assert.equal(
    field(() => parseSpan({ startDate: '2027-02-30', endDate: '2027-03-01' })),
    'startDate',
  );
});

test('a span becomes instants in the zone of the site', () => {
  const days = { startDate: '2027-01-04', endDate: '2027-01-05', startLocal: null, endLocal: null };
  const bangkok = spanInstants(days, 'Asia/Bangkok');
  assert.deepEqual(
    [iso(bangkok.startMs), iso(bangkok.endMs)],
    ['2027-01-03T17:00:00.000Z', '2027-01-05T17:00:00.000Z'],
  );
  const afternoon = spanInstants(
    { startDate: '2027-01-04', endDate: '2027-01-04', startLocal: '13:00', endLocal: '17:00' },
    'Asia/Bangkok',
  );
  assert.deepEqual(
    [iso(afternoon.startMs), iso(afternoon.endMs)],
    ['2027-01-04T06:00:00.000Z', '2027-01-04T10:00:00.000Z'],
  );
});

test('two requests of one person overlap on the calendar', () => {
  const day = (date: string, from?: string, to?: string) => ({
    startDate: date,
    endDate: date,
    startLocal: from ?? null,
    endLocal: to ?? null,
  });
  assert.equal(spansOverlap(day('2027-01-04'), day('2027-01-04', '13:00', '14:00')), true);
  assert.equal(
    spansOverlap(day('2027-01-04', '09:00', '12:00'), day('2027-01-04', '12:00', '14:00')),
    false,
  );
  assert.equal(spansOverlap(day('2027-01-04'), day('2027-01-05')), false);
});

test('a shift that covers approved time off is reported once per date', () => {
  const paid = new Set(['WORK', 'BREAK']);
  const shift = (userId: string, dateLocal: string, startLocal = '09:00') =>
    planShift({
      userId,
      dateLocal,
      timeZone: 'Asia/Bangkok',
      startLocal,
      durationMin: 540,
      segments: [],
      paidActivities: paid,
    });
  const off = (userId: string, span: Parameters<typeof spanInstants>[0]) => ({
    userId,
    ...spanInstants(span, 'Asia/Bangkok'),
  });
  const afternoon = off('a', {
    startDate: '2027-01-04',
    endDate: '2027-01-04',
    startLocal: '13:00',
    endLocal: '17:00',
  });
  assert.deepEqual(
    timeOffViolations([shift('a', '2027-01-04'), shift('b', '2027-01-04')], [afternoon]),
    [{ code: 'ON_TIME_OFF', userId: 'a', dateLocal: '2027-01-04' }],
  );
  // a morning off does not touch a night shift that starts 22:00
  const morning = off('a', {
    startDate: '2027-01-04',
    endDate: '2027-01-04',
    startLocal: '06:00',
    endLocal: '12:00',
  });
  assert.deepEqual(timeOffViolations([shift('a', '2027-01-04', '22:00')], [morning]), []);
  // a whole day off covers the night shift of the day before that runs past midnight
  const wholeDay = off('a', {
    startDate: '2027-01-05',
    endDate: '2027-01-05',
    startLocal: null,
    endLocal: null,
  });
  assert.deepEqual(
    timeOffViolations([shift('a', '2027-01-04', '22:00')], [wholeDay]).map(
      (item) => item.dateLocal,
    ),
    ['2027-01-04'],
  );
  // shifts published elsewhere are not reported here
  assert.deepEqual(
    timeOffViolations([{ ...shift('a', '2027-01-04'), external: true }], [afternoon]),
    [],
  );
});
