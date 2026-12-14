import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DispositionChoice, DispositionChoices } from './agent-api';
import { choiceForSubmit, choiceName, effectiveChoice, groupChoices } from './dispositions';

const item = (id: string, category: string | null): DispositionChoice => ({
  id,
  code: id.toUpperCase(),
  name: { th: `TH ${id}`, en: `En ${id}` },
  category,
  outcomeKind: 'CUSTOMER_ASSISTED',
});
const set = (patch: Partial<DispositionChoices> = {}): DispositionChoices => ({
  required: true,
  defaultDispositionId: null,
  dispositions: [item('a', 'Sales'), item('b', null), item('c', 'Sales')],
  ...patch,
});

test('choices group by category where the first item of the category appears', () => {
  assert.deepEqual(
    groupChoices(set()).map((group) => [group.category, group.items.map((entry) => entry.id)]),
    [
      ['Sales', ['a', 'c']],
      [null, ['b']],
    ],
  );
});

test('the default is preselected and decides what is sent', () => {
  assert.equal(effectiveChoice(set({ defaultDispositionId: 'b' }), undefined)?.id, 'b');
  assert.equal(effectiveChoice(set({ defaultDispositionId: 'b' }), 'a')?.id, 'a');
  assert.deepEqual(choiceForSubmit(set({ defaultDispositionId: 'b' }), undefined), {
    dispositionId: 'b',
  });
  assert.deepEqual(
    choiceForSubmit(set({ required: false, defaultDispositionId: 'b' }), undefined),
    {},
  );
  assert.deepEqual(choiceForSubmit(set(), 'c'), { dispositionId: 'c' });
  assert.equal(choiceForSubmit(set(), undefined), null);
  assert.equal(choiceForSubmit(set({ required: false }), undefined), null);
});

test('names follow the UI language', () => {
  assert.equal(choiceName({ th: 'TH', en: 'A' }, 'th-TH'), 'TH');
  assert.equal(choiceName({ th: 'TH', en: 'A' }, 'en'), 'A');
});
