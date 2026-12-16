import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DispositionsApiError,
  createDispositionsApi,
  type DispositionSetView,
  type DispositionView,
} from './dispositions/api.js';
import {
  availableToAdd,
  dispositionInput,
  dispositionName,
  dispositionPath,
  dispositionProblems,
  dispositionsError,
  effectiveSet,
  groupByCategory,
  moveItem,
  newDispositionDraft,
  queueInput,
  queueProblem,
  removeItem,
  setChoices,
  setProblems,
  withSet,
} from './dispositions/model.js';

const item = (id: string, extra: Partial<DispositionView> = {}): DispositionView => ({
  id,
  code: id.toUpperCase(),
  nameTh: `th-${id}`,
  nameEn: `en-${id}`,
  category: null,
  outcomeKind: 'CUSTOMER_ASSISTED',
  enabled: true,
  updatedAt: '2026-12-14T00:00:00.000Z',
  ...extra,
});

const set = (
  id: string,
  items: string[],
  extra: Partial<DispositionSetView> = {},
): DispositionSetView => ({
  id,
  name: id,
  isDefault: false,
  items,
  updatedAt: '2026-12-14T00:00:00.000Z',
  queues: [],
  ...extra,
});

test('groupByCategory puts no category first, then categories and names in order', () => {
  const groups = groupByCategory(
    [
      item('b', { category: 'Billing', nameEn: 'Zeta' }),
      item('a', { category: 'Billing', nameEn: 'Alpha' }),
      item('c'),
      item('d', { category: 'Access' }),
    ],
    'en',
  );
  assert.deepEqual(
    groups.map((group) => [group.category, group.items.map((entry) => entry.id)]),
    [
      [null, ['c']],
      ['Access', ['d']],
      ['Billing', ['a', 'b']],
    ],
  );
});

test('dispositionName falls back to the other language and then the code', () => {
  assert.equal(dispositionName(item('a'), 'en'), 'en-a');
  assert.equal(dispositionName(item('a', { nameEn: ' ' }), 'en'), 'th-a');
  assert.equal(dispositionName(item('a', { nameEn: '', nameTh: '' }), 'th'), 'A');
  assert.equal(dispositionPath(item('a', { category: 'Billing' }), 'en'), 'Billing › en-a');
});

test('dispositionProblems checks the code only for a new disposition', () => {
  const draft = { ...newDispositionDraft(), nameTh: 'x', nameEn: 'x' };
  assert.deepEqual(dispositionProblems(draft, true), { code: 'codeRequired' });
  assert.deepEqual(dispositionProblems({ ...draft, code: 'lower' }, true), { code: 'codeFormat' });
  assert.deepEqual(dispositionProblems({ ...draft, code: '9X' }, true), { code: 'codeFormat' });
  assert.deepEqual(dispositionProblems({ ...draft, code: 'A_1' }, true), {});
  assert.deepEqual(dispositionProblems(draft, false), {});
  assert.deepEqual(dispositionProblems({ ...draft, nameTh: ' ', nameEn: 'y'.repeat(81) }, false), {
    nameTh: 'nameThRequired',
    nameEn: 'tooLong',
  });
});

test('dispositionInput trims and turns an empty category into null', () => {
  assert.deepEqual(
    dispositionInput({ ...newDispositionDraft(), nameTh: ' a ', nameEn: ' b ', category: '  ' }),
    { nameTh: 'a', nameEn: 'b', category: null, outcomeKind: 'CUSTOMER_ASSISTED' },
  );
});

test('moveItem swaps neighbours and ignores moves past either end', () => {
  assert.deepEqual(moveItem(['a', 'b', 'c'], 1, -1), ['b', 'a', 'c']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 1, 1), ['a', 'c', 'b']);
  assert.deepEqual(moveItem(['a', 'b'], 0, -1), ['a', 'b']);
  assert.deepEqual(moveItem(['a', 'b'], 1, 1), ['a', 'b']);
  assert.deepEqual(removeItem(['a', 'b', 'c'], 1), ['a', 'c']);
});

test('availableToAdd offers only enabled dispositions that are not in the set yet', () => {
  const list = [item('a'), item('b', { enabled: false }), item('c')];
  assert.deepEqual(
    availableToAdd(list, ['a']).map((entry) => entry.id),
    ['c'],
  );
});

test('setProblems needs a name and between one and the limit of items', () => {
  assert.deepEqual(setProblems(' ', [], 50), { name: 'nameRequired', items: 'itemsRequired' });
  assert.deepEqual(setProblems('ok', ['a', 'b'], 1), { items: 'itemsTooMany' });
  assert.deepEqual(setProblems('ok', ['a'], 50), {});
});

test('a queue that is not required needs a default that its set offers and that is enabled', () => {
  const dispositions = [item('a'), item('b', { enabled: false }), item('c')];
  const sets = [set('s1', ['a', 'b'], { isDefault: true }), set('s2', ['c'])];
  assert.equal(effectiveSet(null, sets)?.id, 's1');
  assert.deepEqual(
    setChoices(sets[0], dispositions).map((entry) => entry.id),
    ['a'],
  );
  const base = { setId: null, required: false, defaultDispositionId: null, limited: false };
  assert.equal(queueProblem({ ...base, required: true }, sets, dispositions), undefined);
  // AM2.2: a time limit closes work with the default, also where Agents must choose
  assert.equal(
    queueProblem({ ...base, required: true, limited: true }, sets, dispositions),
    'defaultRequired',
  );
  assert.equal(queueProblem(base, sets, dispositions), 'defaultRequired');
  assert.equal(
    queueProblem({ ...base, defaultDispositionId: 'b' }, sets, dispositions),
    'defaultNotInSet',
  );
  assert.equal(
    queueProblem({ ...base, defaultDispositionId: 'c' }, sets, dispositions),
    'defaultNotInSet',
  );
  assert.equal(queueProblem({ ...base, defaultDispositionId: 'a' }, sets, dispositions), undefined);
  assert.equal(
    queueProblem({ ...base, setId: 's2', defaultDispositionId: 'c' }, sets, dispositions),
    undefined,
  );
});

test('withSet drops a default that the new set does not offer and queueInput drops it when required', () => {
  const dispositions = [item('a'), item('c')];
  const sets = [set('s1', ['a'], { isDefault: true }), set('s2', ['c'])];
  const draft = { setId: null, required: false, defaultDispositionId: 'a', limited: false };
  assert.equal(withSet(draft, 's2', sets, dispositions).defaultDispositionId, null);
  assert.equal(withSet(draft, null, sets, dispositions).defaultDispositionId, 'a');
  assert.deepEqual(queueInput({ ...draft, required: true }), {
    setId: null,
    required: true,
    defaultDispositionId: null,
  });
});

test('dispositionsError maps the API codes and keeps the field and the blocking queues', () => {
  const queues = [{ id: 'q1', name: 'Support' }];
  assert.deepEqual(
    dispositionsError(new DispositionsApiError(409, 'DISPOSITION_IS_DEFAULT', undefined, queues)),
    { key: 'DISPOSITION_IS_DEFAULT', queues },
  );
  assert.deepEqual(dispositionsError(new DispositionsApiError(409, 'CODE_TAKEN', 'code')), {
    key: 'CODE_TAKEN',
    field: 'code',
  });
  assert.equal(dispositionsError(new DispositionsApiError(401, undefined)).key, 'SIGNED_OUT');
  assert.equal(dispositionsError(new DispositionsApiError(403, undefined)).key, 'FORBIDDEN');
  assert.equal(dispositionsError(new DispositionsApiError(404, undefined)).key, 'UNAVAILABLE');
  assert.equal(dispositionsError(new Error('x')).key, 'UNKNOWN');
});

test('the client sends the revision it read and reads the error body', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createDispositionsApi({
    baseUrl: 'https://api.example/',
    accessToken: () => 'token',
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (calls.length === 2)
        return new Response(JSON.stringify({ code: 'STALE' }), { status: 409 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  const current = item('a/1');
  await api.saveDisposition(current, {
    nameTh: 'a',
    nameEn: 'b',
    category: null,
    outcomeKind: 'CUSTOMER_ASSISTED',
    enabled: false,
  });
  assert.equal(calls[0]!.url, 'https://api.example/api/v1/dispositions/a%2F1');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    nameTh: 'a',
    nameEn: 'b',
    category: null,
    outcomeKind: 'CUSTOMER_ASSISTED',
    enabled: false,
    expectedUpdatedAt: current.updatedAt,
  });
  await assert.rejects(
    api.saveQueue(
      {
        queueId: 'q1',
        queueName: 'Q',
        setId: null,
        required: true,
        defaultDispositionId: null,
        updatedAt: null,
      },
      { setId: null, required: true, defaultDispositionId: null },
    ),
    (error: unknown) => error instanceof DispositionsApiError && error.code === 'STALE',
  );
  assert.equal(calls[1]!.url, 'https://api.example/api/v1/dispositions/queues/q1');
  assert.equal(JSON.parse(String(calls[1]!.init.body)).expectedUpdatedAt, null);
});

test('dispositionsError keeps the sets that would be left without an enabled disposition', () => {
  const sets = [{ id: 's1', name: 'Standard' }];
  assert.deepEqual(
    dispositionsError(
      new DispositionsApiError(409, 'SET_WOULD_BE_EMPTY', undefined, undefined, sets),
    ),
    { key: 'SET_WOULD_BE_EMPTY', sets },
  );
  assert.deepEqual(
    dispositionsError(new DispositionsApiError(409, 'SET_WOULD_BE_EMPTY', 'items')),
    {
      key: 'SET_WOULD_BE_EMPTY',
      field: 'items',
    },
  );
});
