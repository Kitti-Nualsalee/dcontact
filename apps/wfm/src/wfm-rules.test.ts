import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILT_IN_ACTIVITY_TYPES,
  WfmRuleError,
  findViolations,
  parseLaborRules,
  parseSegments,
  planShift,
  type LaborRules,
  type PlannedShift,
  type ShiftSegment,
} from './wfm-rules.js';

const known = new Set(BUILT_IN_ACTIVITY_TYPES.map((type) => type.code));
const paid = new Set(
  BUILT_IN_ACTIVITY_TYPES.filter((type) => type.isPaid).map((type) => type.code),
);
const LUNCH: ShiftSegment = { activity: 'LUNCH', offsetMin: 240, durationMin: 60 };

function shift(
  userId: string,
  dateLocal: string,
  startLocal = '09:00',
  durationMin = 540,
  segments: ShiftSegment[] = [LUNCH],
): PlannedShift {
  return planShift({
    userId,
    dateLocal,
    timeZone: 'Asia/Bangkok',
    startLocal,
    durationMin,
    segments,
    paidActivities: paid,
  });
}

const codes = (shifts: PlannedShift[], rules: LaborRules) =>
  findViolations(shifts, rules).map((violation) => `${violation.code}@${violation.dateLocal}`);

function field(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof WfmRuleError);
    return error.field;
  }
  return assert.fail('expected a rule error');
}

test('labor rules: every key is optional, an unknown key or a value out of range is refused', () => {
  assert.deepEqual(parseLaborRules({}), {});
  assert.deepEqual(
    parseLaborRules({ maxHoursPerDay: 8, overtimePolicy: { allowed: true, maxHoursPerWeek: 12 } }),
    { maxHoursPerDay: 8, overtimePolicy: { allowed: true, maxHoursPerWeek: 12 } },
  );
  assert.equal(
    field(() => parseLaborRules({ maxHourPerDay: 8 })),
    'maxHourPerDay',
  );
  assert.equal(
    field(() => parseLaborRules({ maxHoursPerDay: 0 })),
    'maxHoursPerDay',
  );
  assert.equal(
    field(() => parseLaborRules({ minDaysOffPerWeek: 1.5 })),
    'minDaysOffPerWeek',
  );
  assert.equal(
    field(() => parseLaborRules({ nightShiftStartLocal: '25:00' })),
    'nightShiftStartLocal',
  );
  assert.equal(
    field(() => parseLaborRules({ overtimePolicy: {} })),
    'overtimePolicy.allowed',
  );
  assert.equal(
    field(() => parseLaborRules([])),
    'rules',
  );
});

test('segments: inside the shift, not overlapping, known activity, returned in start order', () => {
  const sorted = parseSegments(
    [LUNCH, { activity: 'BREAK', offsetMin: 120, durationMin: 15 }],
    540,
    known,
  );
  assert.deepEqual(
    sorted.map((segment) => segment.activity),
    ['BREAK', 'LUNCH'],
  );
  assert.equal(
    field(() => parseSegments([{ activity: 'NAP', offsetMin: 0, durationMin: 10 }], 540, known)),
    'segments.0.activity',
  );
  assert.equal(
    field(() =>
      parseSegments([{ activity: 'LUNCH', offsetMin: 500, durationMin: 60 }], 540, known),
    ),
    'segments.0.durationMin',
  );
  assert.equal(
    field(() =>
      parseSegments([LUNCH, { activity: 'BREAK', offsetMin: 290, durationMin: 15 }], 540, known),
    ),
    'segments.1.offsetMin',
  );
});

test('a planned shift excludes unpaid segments from its hours and measures the longest stretch without rest', () => {
  const planned = shift('a', '2027-01-04');
  assert.equal(planned.paidMin, 480);
  assert.equal(planned.longestStretchMin, 240);
  assert.equal(planned.restMin, 60);
  assert.equal(new Date(planned.startMs).toISOString(), '2027-01-04T02:00:00.000Z');
  assert.equal(new Date(planned.endMs).toISOString(), '2027-01-04T11:00:00.000Z');
});

test('no rules: only overlapping shifts of one agent are a violation', () => {
  const night = shift('a', '2027-01-04', '22:00', 540);
  const morning = shift('a', '2027-01-05', '06:00', 540);
  assert.deepEqual(codes([night, morning, shift('b', '2027-01-05', '06:00')], {}), [
    'SHIFT_OVERLAP@2027-01-05',
  ]);
});

test('rest between shifts counts real elapsed time across midnight', () => {
  const late = shift('a', '2027-01-04', '14:00', 540);
  const early = shift('a', '2027-01-05', '08:00', 540);
  const rules = { minRestBetweenShiftsHours: 11 };
  assert.deepEqual(findViolations([late, early], rules), [
    { code: 'MIN_REST_BETWEEN_SHIFTS', userId: 'a', dateLocal: '2027-01-05', limit: 11, actual: 9 },
  ]);
  assert.deepEqual(codes([late, shift('a', '2027-01-05', '10:00', 540)], rules), []);
});

test('daily hours use paid time; overtime lifts the daily limit and raises the weekly one', () => {
  const long = shift('a', '2027-01-04', '08:00', 660);
  assert.deepEqual(codes([long], { maxHoursPerDay: 8 }), ['MAX_HOURS_PER_DAY@2027-01-04']);
  assert.deepEqual(codes([shift('a', '2027-01-04')], { maxHoursPerDay: 8 }), []);
  const week = ['04', '05', '06', '07', '08'].map((day) =>
    shift('a', `2027-01-${day}`, '08:00', 660),
  );
  // 5 × 10 paid hours = 50
  assert.ok(
    codes(week, { maxHoursPerDay: 8, maxHoursPerWeek: 48 }).includes(
      'MAX_HOURS_PER_WEEK@2027-01-04',
    ),
  );
  assert.deepEqual(
    codes(week, {
      maxHoursPerDay: 8,
      maxHoursPerWeek: 48,
      overtimePolicy: { allowed: true, maxHoursPerWeek: 12 },
    }),
    [],
  );
});

test('a week is Monday to Sunday: hours and days off are counted per week', () => {
  // Thursday to the next Wednesday: 4 days in the first week, 3 in the second
  const days = ['07', '08', '09', '10', '11', '12', '13'].map((day) =>
    shift('a', `2027-01-${day}`),
  );
  assert.deepEqual(codes(days, { maxHoursPerWeek: 40, minDaysOffPerWeek: 1 }), []);
  const full = ['04', '05', '06', '07', '08', '09', '10'].map((day) =>
    shift('a', `2027-01-${day}`),
  );
  assert.deepEqual(codes(full, { minDaysOffPerWeek: 1 }), ['MIN_DAYS_OFF_PER_WEEK@2027-01-04']);
});

test('consecutive work days are reported once, on the first day past the limit', () => {
  const days = ['07', '08', '09', '10', '11', '12', '13', '14'].map((day) =>
    shift('a', `2027-01-${day}`),
  );
  assert.deepEqual(findViolations(days, { maxConsecutiveWorkDays: 6 }), [
    {
      code: 'MAX_CONSECUTIVE_WORK_DAYS',
      userId: 'a',
      dateLocal: '2027-01-13',
      limit: 6,
      actual: 8,
    },
  ]);
  const gap = days.filter((day) => day.dateLocal !== '2027-01-10');
  assert.deepEqual(codes(gap, { maxConsecutiveWorkDays: 6 }), []);
});

test('a break is needed before the limit and must be long enough', () => {
  const rules = { breakAfterHours: 5, minBreakMinutes: 60 };
  assert.deepEqual(codes([shift('a', '2027-01-04')], rules), []);
  assert.deepEqual(codes([shift('a', '2027-01-04', '09:00', 540, [])], rules), [
    'BREAK_REQUIRED@2027-01-04',
  ]);
  const lateLunch = [{ activity: 'LUNCH', offsetMin: 330, durationMin: 60 }];
  assert.deepEqual(codes([shift('a', '2027-01-04', '09:00', 540, lateLunch)], rules), [
    'BREAK_REQUIRED@2027-01-04',
  ]);
  const shortBreak = [{ activity: 'BREAK', offsetMin: 240, durationMin: 15 }];
  assert.deepEqual(findViolations([shift('a', '2027-01-04', '09:00', 540, shortBreak)], rules), [
    { code: 'BREAK_REQUIRED', userId: 'a', dateLocal: '2027-01-04', limit: 60, actual: 15 },
  ]);
  // a short shift needs no break
  assert.deepEqual(codes([shift('a', '2027-01-04', '09:00', 240, [])], rules), []);
});

test('shifts published by another schedule are context: they cause violations but are never reported alone', () => {
  const external = (dateLocal: string, startLocal = '09:00') => ({
    ...shift('a', dateLocal, startLocal),
    external: true,
  });
  // two external shifts overlapping each other are not this schedule's problem
  assert.deepEqual(codes([external('2027-01-04'), external('2027-01-04', '10:00')], {}), []);
  // an own shift overlapping an external one is reported on the own shift
  assert.deepEqual(codes([shift('a', '2027-01-04'), external('2027-01-04', '12:00')], {}), [
    'SHIFT_OVERLAP@2027-01-04',
  ]);
  // the week before belongs to another schedule; together they exceed six days in a row
  const before = ['06', '07', '08', '09', '10'].map((day) => external(`2027-01-${day}`));
  const own = ['11', '12'].map((day) => shift('a', `2027-01-${day}`));
  assert.deepEqual(codes([...before, ...own], { maxConsecutiveWorkDays: 6 }), [
    'MAX_CONSECUTIVE_WORK_DAYS@2027-01-12',
  ]);
  assert.deepEqual(codes(before, { maxConsecutiveWorkDays: 3, maxHoursPerWeek: 10 }), []);
});

test('a minimum break needs the hours it applies after', () => {
  assert.equal(
    field(() => parseLaborRules({ minBreakMinutes: 60 })),
    'breakAfterHours',
  );
  assert.deepEqual(parseLaborRules({ breakAfterHours: 5, minBreakMinutes: 60 }), {
    breakAfterHours: 5,
    minBreakMinutes: 60,
  });
});

test('daily hours add up shifts of the same date, including ones published elsewhere', () => {
  const morning = shift('a', '2027-01-04', '06:00', 360, []);
  const evening = { ...shift('a', '2027-01-04', '13:00', 360, []), external: true };
  assert.deepEqual(findViolations([morning, evening], { maxHoursPerDay: 8 }), [
    { code: 'MAX_HOURS_PER_DAY', userId: 'a', dateLocal: '2027-01-04', limit: 8, actual: 12 },
  ]);
  // two shifts published elsewhere are not this schedule's problem
  assert.deepEqual(codes([{ ...morning, external: true }, evening], { maxHoursPerDay: 8 }), []);
});

test('hours are elapsed time across a clock change, and a shift lost in the gap is reported', () => {
  const london = (dateLocal: string, startLocal: string, durationMin: number) =>
    planShift({
      userId: 'a',
      dateLocal,
      timeZone: 'Europe/London',
      startLocal,
      durationMin,
      segments: [],
      paidActivities: paid,
    });
  assert.equal(london('2027-10-30', '22:00', 540).paidMin, 600);
  assert.equal(london('2027-03-27', '22:00', 540).paidMin, 480);
  assert.deepEqual(codes([london('2027-03-28', '01:00', 30)], {}), [
    'SHIFT_IN_CLOCK_GAP@2027-03-28',
  ]);
});
