import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BusinessHoursApiError,
  createBusinessHoursApi,
  type Closure,
  type ClosureSet,
  type Schedule,
} from './business-hours/api.js';
import {
  applyToOpenDays,
  businessHoursError,
  changeMoment,
  closureDraft,
  closureInput,
  closureProblem,
  closureSetDraft,
  closureSetInput,
  closureSetProblems,
  hasClosureSetProblems,
  hasScheduleProblems,
  newClosureDraft,
  newScheduleDraft,
  nextClosure,
  sameClosureSet,
  sameSchedule,
  scheduleDraft,
  scheduleInput,
  scheduleProblems,
  THAI_FIXED_HOLIDAYS,
  weeklySummary,
  withThaiHolidays,
} from './business-hours/model.js';

const schedule = (weekly: Schedule['weekly'], extra: Partial<Schedule> = {}): Schedule => ({
  id: 's-1',
  name: 'Office',
  timezone: 'Asia/Bangkok',
  weekly,
  status: 'ACTIVE',
  closureSetId: null,
  updatedAt: '2026-12-14T03:00:00.000Z',
  usedBy: [],
  open: true,
  changesAt: null,
  ...extra,
});

const closure = (extra: Partial<Closure> = {}): Closure => ({
  id: 'c-1',
  name: 'Day',
  startDate: '2026-05-01',
  endDate: '2026-05-01',
  startTime: null,
  endTime: null,
  recursYearly: false,
  ...extra,
});

test('a schedule goes to a draft and back without changing, and midnight is written 24:00', () => {
  const saved = schedule([
    { day: 6, open: '09:00', close: '12:00' },
    { day: 1, open: '13:00', close: '24:00' },
    { day: 1, open: '08:00', close: '12:00' },
    { day: 5, open: '22:00', close: '02:00' },
  ]);
  const draft = scheduleDraft(saved);
  // a time field cannot show 24:00
  assert.deepEqual(
    draft.days[1]!.map((w) => [w.open, w.close]),
    [
      ['08:00', '12:00'],
      ['13:00', '00:00'],
    ],
  );
  assert.deepEqual(scheduleInput(draft), {
    name: 'Office',
    timezone: 'Asia/Bangkok',
    status: 'ACTIVE',
    closureSetId: null,
    weekly: [
      { day: 1, open: '08:00', close: '12:00' },
      { day: 1, open: '13:00', close: '24:00' },
      { day: 5, open: '22:00', close: '02:00' },
      { day: 6, open: '09:00', close: '12:00' },
    ],
  });
  assert.equal(sameSchedule(draft, scheduleDraft(saved)), true);
  assert.equal(sameSchedule({ ...draft, active: false }, scheduleDraft(saved)), false);
  assert.equal(scheduleInput({ ...draft, active: false, name: '  Desk ' }).status, 'DRAFT');
  assert.equal(scheduleInput({ ...draft, name: '  Desk ' }).name, 'Desk');
});

test('a new schedule is office hours on weekdays and only needs a name', () => {
  const draft = newScheduleDraft('Asia/Bangkok');
  assert.deepEqual(
    scheduleInput(draft).weekly.map((w) => w.day),
    [1, 2, 3, 4, 5],
  );
  assert.equal(draft.active, true);
  assert.deepEqual(scheduleProblems(draft), { name: 'nameRequired', windows: {} });
  assert.equal(hasScheduleProblems(scheduleProblems({ ...draft, name: 'Office' })), false);
  assert.equal(scheduleProblems({ ...draft, name: 'x'.repeat(81) }).name, 'nameRequired');
});

test('a window needs both times, and two windows of one day must not share a minute', () => {
  const draft = newScheduleDraft('Asia/Bangkok');
  draft.name = 'Office';
  draft.days[1] = [
    { key: 'a', open: '09:00', close: '12:00' },
    { key: 'b', open: '11:00', close: '13:00' },
    { key: 'c', open: '', close: '18:00' },
  ];
  // a night window ends the next day, so one that opens before it ends overlaps
  draft.days[2] = [
    { key: 'd', open: '20:00', close: '02:00' },
    { key: 'e', open: '23:00', close: '23:30' },
  ];
  // back to back is fine, and so is a whole day written as 00:00–00:00
  draft.days[3] = [
    { key: 'f', open: '09:00', close: '12:00' },
    { key: 'g', open: '12:00', close: '00:00' },
  ];
  draft.days[4] = [{ key: 'h', open: '00:00', close: '00:00' }];
  // any other window that opens and closes at the same minute is refused, as at the API
  draft.days[5] = [{ key: 'i', open: '09:00', close: '09:00' }];
  assert.deepEqual(scheduleProblems(draft).windows, {
    b: 'overlap',
    c: 'timeRequired',
    e: 'overlap',
    i: 'sameTime',
  });
});

test('one day is copied to the other open days only', () => {
  const draft = newScheduleDraft('Asia/Bangkok');
  draft.days[1] = [
    { key: 'a', open: '08:30', close: '12:00' },
    { key: 'b', open: '13:00', close: '17:30' },
  ];
  const next = applyToOpenDays(draft, 1);
  for (const day of [2, 3, 4, 5])
    assert.deepEqual(
      next.days[day]!.map((w) => [w.open, w.close]),
      [
        ['08:30', '12:00'],
        ['13:00', '17:30'],
      ],
    );
  assert.deepEqual(next.days[6], []);
  assert.deepEqual(next.days[0], []);
  // every copied row is its own row
  assert.equal(new Set(DAY_KEYS(next)).size, 10);
});
const DAY_KEYS = (draft: ReturnType<typeof newScheduleDraft>) =>
  Object.values(draft.days).flatMap((windows) => windows.map((w) => w.key));

test('the weekly summary joins consecutive days with the same windows, Monday first', () => {
  assert.deepEqual(
    weeklySummary([
      ...[1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' })),
      { day: 6, open: '09:00', close: '12:00' },
      { day: 0, open: '09:00', close: '12:00' },
    ]),
    [
      { from: 1, to: 5, windows: [{ open: '09:00', close: '18:00' }] },
      { from: 6, to: 0, windows: [{ open: '09:00', close: '12:00' }] },
    ],
  );
  // a closed day in between breaks the run
  assert.deepEqual(
    weeklySummary([
      { day: 1, open: '09:00', close: '18:00' },
      { day: 3, open: '09:00', close: '18:00' },
    ]).map((g) => [g.from, g.to]),
    [
      [1, 1],
      [3, 3],
    ],
  );
  assert.deepEqual(weeklySummary([]), []);
});

test('a closure goes to a draft and back; the end of a day is shown as a time a field can hold', () => {
  const whole = closure({ endDate: '2026-05-03', recursYearly: true });
  assert.deepEqual(closureInput(closureDraft(whole)), {
    name: 'Day',
    startDate: '2026-05-01',
    endDate: '2026-05-03',
    startTime: null,
    endTime: null,
    recursYearly: true,
  });
  // same day until midnight: 24:00 at the API, 00:00 in the field
  const evening = closure({ startTime: '12:00', endTime: '24:00' });
  assert.equal(closureDraft(evening).endTime, '00:00');
  assert.equal(closureInput(closureDraft(evening)).endTime, '24:00');
  // the end of a later day is the start of the day after it
  const long = closure({ endDate: '2026-05-03', startTime: '12:00', endTime: '24:00' });
  const draft = closureDraft(long);
  assert.deepEqual([draft.endDate, draft.endTime], ['2026-05-04', '00:00']);
  assert.deepEqual(
    [closureInput(draft).endDate, closureInput(draft).endTime],
    ['2026-05-04', '00:00'],
  );
});

test('a closure says what is wrong with it', () => {
  const base = { ...newClosureDraft('2026-05-01'), name: 'Day' };
  assert.equal(closureProblem(base), undefined);
  assert.equal(closureProblem({ ...base, name: ' ' }), 'nameRequired');
  assert.equal(closureProblem({ ...base, startDate: '' }), 'dateRequired');
  assert.equal(closureProblem({ ...base, endDate: '2026-02-30' }), 'dateRequired');
  assert.equal(closureProblem({ ...base, endDate: '2026-04-30' }), 'endBeforeStart');
  const timed = { ...base, allDay: false, startTime: '12:00', endTime: '13:00' };
  assert.equal(closureProblem(timed), undefined);
  assert.equal(closureProblem({ ...timed, endTime: '' }), 'timeRequired');
  assert.equal(closureProblem({ ...timed, endTime: '12:00' }), 'endNotAfterStart');
  assert.equal(closureProblem({ ...timed, endTime: '00:00' }), undefined);
  // across days the end may be earlier on the clock
  assert.equal(closureProblem({ ...timed, endDate: '2026-05-02', endTime: '08:00' }), undefined);
  // a yearly closure must be shorter than a year
  assert.equal(closureProblem({ ...base, endDate: '2027-04-30', recursYearly: true }), undefined);
  assert.equal(
    closureProblem({ ...base, endDate: '2027-05-01', recursYearly: true }),
    'yearlyTooLong',
  );

  const set: ClosureSet = {
    id: 'set',
    name: 'Holidays',
    updatedAt: '2026-01-01T00:00:00.000Z',
    closures: [closure()],
    usedBy: [],
  };
  const draft = closureSetDraft(set);
  assert.equal(hasClosureSetProblems(closureSetProblems(draft)), false);
  assert.equal(sameClosureSet(draft, closureSetDraft(set)), true);
  assert.deepEqual(
    closureSetInput(draft).closures.map((c) => c.name),
    ['Day'],
  );
  const broken = {
    name: '',
    closures: [...draft.closures, { ...newClosureDraft('2026-06-01'), key: 'x' }],
  };
  assert.deepEqual(closureSetProblems(broken), {
    name: 'nameRequired',
    closures: { x: 'nameRequired' },
  });
  assert.equal(sameClosureSet(broken, closureSetDraft(set)), false);
});

test('the fixed-date Thai holidays are added once, as yearly whole days', () => {
  const name = (id: string) => `holiday:${id}`;
  const first = withThaiHolidays({ name: 'TH', closures: [] }, 2027, name);
  assert.equal(first.added, THAI_FIXED_HOLIDAYS.length);
  assert.equal(first.added, 13);
  const songkran = first.draft.closures.find((c) => c.name === 'holiday:songkran')!;
  assert.deepEqual(
    [songkran.startDate, songkran.endDate, songkran.allDay, songkran.recursYearly],
    ['2027-04-13', '2027-04-15', true, true],
  );
  assert.equal(hasClosureSetProblems(closureSetProblems(first.draft)), false);
  // again adds nothing; one the Admin removed comes back
  assert.equal(withThaiHolidays(first.draft, 2028, name).added, 0);
  const without = {
    ...first.draft,
    closures: first.draft.closures.filter((c) => c.name !== 'holiday:labour'),
  };
  const again = withThaiHolidays(without, 2028, name);
  assert.equal(again.added, 1);
  assert.equal(
    again.draft.closures.find((c) => c.name === 'holiday:labour')!.startDate,
    '2028-05-01',
  );
  // the list reads like a calendar: by month and day, whatever the year an entry was added in
  assert.deepEqual(
    again.draft.closures.slice(0, 3).map((c) => c.startDate.slice(5)),
    ['01-01', '04-06', '04-13'],
  );
  // never more than the room the set has left
  assert.equal(withThaiHolidays({ name: 'TH', closures: [] }, 2027, name, 4).added, 4);
  // a yearly closure that runs over the new year already covers both of its holidays
  const overNewYear = closureSetDraft({
    id: 'set',
    name: 'TH',
    updatedAt: '2026-12-01T00:00:00.000Z',
    usedBy: [],
    closures: [
      closure({ startDate: '2026-12-31', endDate: '2027-01-01', recursYearly: true }),
      // one that happens once, or only for part of a day, covers nothing
      closure({ id: 'c-2', startDate: '2026-05-01', endDate: '2026-05-01' }),
    ],
  });
  const rest = withThaiHolidays(overNewYear, 2027, name);
  assert.equal(rest.added, 11);
  assert.deepEqual(
    rest.draft.closures.filter((c) => /newYear/.test(c.name)).map((c) => c.name),
    [],
  );
  assert.ok(rest.draft.closures.some((c) => c.name === 'holiday:labour'));
});

test('the next closure is the nearest one that has not ended, yearly ones included', () => {
  const list = [
    closure({ id: 'past', name: 'Past', startDate: '2026-01-10', endDate: '2026-01-10' }),
    closure({ id: 'event', name: 'Event', startDate: '2026-12-20', endDate: '2026-12-21' }),
    closure({
      id: 'newyear',
      name: 'New year',
      startDate: '2025-12-31',
      endDate: '2026-01-01',
      recursYearly: true,
    }),
    closure({
      id: 'labour',
      name: 'Labour',
      startDate: '2024-05-01',
      endDate: '2024-05-01',
      recursYearly: true,
    }),
  ];
  assert.deepEqual(pick(nextClosure(list, '2026-12-14')), ['event', '2026-12-20']);
  assert.deepEqual(pick(nextClosure(list, '2026-12-21')), ['event', '2026-12-21']);
  assert.deepEqual(pick(nextClosure(list, '2026-12-22')), ['newyear', '2026-12-31']);
  // 1 January is still inside the closure that started on 31 December
  assert.deepEqual(pick(nextClosure(list, '2027-01-01')), ['newyear', '2027-01-01']);
  assert.deepEqual(pick(nextClosure(list, '2027-01-02')), ['labour', '2027-05-01']);
  assert.equal(nextClosure([list[0]!], '2026-12-14'), undefined);

  // 29 February only exists in a leap year: a yearly closure on that day alone waits for one,
  // and one that runs on into March starts on 1 March in other years, as the flow reads it
  const leap = closure({
    id: 'leap',
    name: 'Leap',
    startDate: '2024-02-29',
    endDate: '2024-02-29',
    recursYearly: true,
  });
  const into = closure({
    id: 'into',
    name: 'Into March',
    startDate: '2024-02-29',
    endDate: '2024-03-02',
    recursYearly: true,
  });
  // from March 2026 the next 29 February is too far to count as next
  assert.equal(nextClosure([leap], '2026-03-10'), undefined);
  assert.deepEqual(pick(nextClosure([leap], '2027-12-10')), ['leap', '2028-02-29']);
  assert.deepEqual(pick(nextClosure([into], '2027-01-10')), ['into', '2027-03-01']);
});
const pick = (found: ReturnType<typeof nextClosure>) => [found?.closure.id, found?.date];

test('the next change is a time today and a day with a time otherwise, in the schedule zone', () => {
  const now = new Date('2026-12-14T03:00:00Z'); // Monday 10:00 in Bangkok
  assert.equal(changeMoment('2026-12-14T11:00:00Z', now, 'Asia/Bangkok', 'en-GB'), '18:00');
  const later = changeMoment('2026-12-15T02:00:00Z', now, 'Asia/Bangkok', 'en-GB');
  assert.match(later, /Tue/);
  assert.match(later, /15 Dec/);
  assert.match(later, /09:00/);
  // 17:30 UTC on the 14th is already the 15th in Bangkok
  assert.match(changeMoment('2026-12-14T17:30:00Z', now, 'Asia/Bangkok', 'en-GB'), /Tue.*00:30/);
  // an unknown zone still shows a time instead of failing the page
  assert.match(changeMoment('2026-12-14T11:00:00Z', now, 'Mars/Base', 'en-GB'), /11:00/);
});

test('an API failure maps to the message that explains it', () => {
  const error = (status: number, code?: string, field?: string) =>
    businessHoursError(new BusinessHoursApiError(status, code, field));
  assert.deepEqual(error(409, 'NAME_TAKEN'), { key: 'NAME_TAKEN' });
  assert.deepEqual(error(409, 'IN_USE'), { key: 'IN_USE' });
  assert.deepEqual(error(409, 'LIMIT_REACHED'), { key: 'LIMIT_REACHED' });
  assert.deepEqual(error(409, 'REVISION_CONFLICT'), { key: 'REVISION_CONFLICT' });
  assert.deepEqual(error(400, 'VALIDATION_FAILED', 'closures.3'), {
    key: 'VALIDATION_FAILED',
    field: 'closures.3',
  });
  assert.deepEqual(error(400, 'VALIDATION_FAILED', 'status'), {
    key: 'STATUS_IN_USE',
    field: 'status',
  });
  assert.deepEqual(error(401, 'AUTHORIZATION_CONTEXT_UNAVAILABLE'), { key: 'SIGNED_OUT' });
  assert.deepEqual(error(403), { key: 'FORBIDDEN' });
  // the routes are not there when flows are off for the deployment
  assert.deepEqual(error(404), { key: 'UNAVAILABLE' });
  assert.deepEqual(error(404, 'NOT_FOUND'), { key: 'NOT_FOUND' });
  assert.deepEqual(error(0, 'NETWORK'), { key: 'NETWORK' });
  assert.deepEqual(error(500), { key: 'UNKNOWN' });
  assert.deepEqual(businessHoursError(new Error('boom')), { key: 'UNKNOWN' });
});

test('the client sends the copy it edited so that a stale save is refused', async () => {
  const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
  const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get('authorization'),
    });
    if (String(url).endsWith('/missing'))
      return new Response(JSON.stringify({ code: 'NOT_FOUND', field: 'id' }), { status: 404 });
    return new Response(JSON.stringify({ id: 's-1', updatedAt: 'later' }), { status: 200 });
  }) as typeof globalThis.fetch;
  const api = createBusinessHoursApi({
    baseUrl: 'https://api.test/',
    accessToken: () => 'token',
    fetch,
  });
  const saved = schedule([]);
  const input = scheduleInput(scheduleDraft(saved));
  await api.saveSchedule(saved, input);
  await api.removeSchedule(saved);
  const set: ClosureSet = { id: 'set 1', name: 'H', updatedAt: 'then', closures: [], usedBy: [] };
  await api.saveClosureSet(set, { name: 'H', closures: [] });
  await api.removeClosureSet(set);
  await api.createClosureSet({ name: 'New', closures: [] });
  assert.deepEqual(
    calls.map((call) => [call.method, call.url]),
    [
      ['PUT', 'https://api.test/api/v1/business-hours/s-1'],
      ['DELETE', 'https://api.test/api/v1/business-hours/s-1'],
      ['PUT', 'https://api.test/api/v1/business-hours/closure-sets/set%201'],
      ['DELETE', 'https://api.test/api/v1/business-hours/closure-sets/set%201'],
      ['POST', 'https://api.test/api/v1/business-hours/closure-sets'],
    ],
  );
  assert.equal(
    calls.every((call) => call.auth === 'Bearer token'),
    true,
  );
  assert.deepEqual(calls[0]!.body, { ...input, expectedUpdatedAt: saved.updatedAt });
  assert.deepEqual(calls[1]!.body, { expectedUpdatedAt: saved.updatedAt });
  assert.deepEqual(calls[2]!.body, { name: 'H', closures: [], expectedUpdatedAt: 'then' });

  await assert.rejects(
    api.removeSchedule({ ...saved, id: 'missing' }),
    (error: unknown) =>
      error instanceof BusinessHoursApiError &&
      error.status === 404 &&
      error.code === 'NOT_FOUND' &&
      error.field === 'id',
  );
  // no token = no request
  const signedOut = createBusinessHoursApi({
    baseUrl: 'https://api.test',
    accessToken: () => undefined,
    fetch,
  });
  await assert.rejects(signedOut.list(), (error: unknown) =>
    error instanceof BusinessHoursApiError ? error.status === 401 : false,
  );
  assert.equal(calls.length, 6);
});
