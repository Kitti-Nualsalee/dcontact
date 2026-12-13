import assert from 'node:assert/strict';
import test from 'node:test';
import type { DispositionChoice, DispositionChoices } from './agent-api.js';
import {
  choiceForSubmit,
  effectiveChoice,
  groupChoices,
  resultMatchesIntent,
  savedDispositionName,
  usesButtons,
} from './wrapup-choice.js';

const item = (id: string, category: string | null): DispositionChoice => ({
  id,
  code: id.toUpperCase(),
  name: { th: `ไทย ${id}`, en: `En ${id}` },
  category,
  outcomeKind: 'CUSTOMER_ASSISTED',
});
const set = (patch: Partial<DispositionChoices>): DispositionChoices => ({
  required: true,
  defaultDispositionId: null,
  dispositions: [item('a', 'Sales'), item('b', null), item('c', 'Sales')],
  ...patch,
});

test('choices group by category in the order of first appearance', () => {
  const groups = groupChoices(set({}));
  assert.deepEqual(
    groups.map((group) => [group.category, group.items.map((entry) => entry.id)]),
    [
      ['Sales', ['a', 'c']],
      [null, ['b']],
    ],
  );
});

test('short flat sets stay buttons; categories or more than six become a list', () => {
  const flat = (count: number) =>
    set({ dispositions: Array.from({ length: count }, (_, index) => item(`x${index}`, null)) });
  assert.equal(usesButtons(flat(6)), true);
  assert.equal(usesButtons(flat(7)), false);
  assert.equal(usesButtons(set({})), false);
});

test('the default is preselected and decides what is sent', () => {
  const withDefault = (required: boolean) => set({ required, defaultDispositionId: 'b' });
  assert.equal(effectiveChoice(withDefault(true), undefined)?.id, 'b');
  assert.equal(effectiveChoice(withDefault(true), 'a')?.id, 'a');
  assert.deepEqual(choiceForSubmit(withDefault(true), undefined), { dispositionId: 'b' });
  assert.deepEqual(choiceForSubmit(withDefault(false), undefined), {});
  assert.deepEqual(choiceForSubmit(withDefault(false), 'a'), { dispositionId: 'a' });
  assert.equal(choiceForSubmit(set({}), undefined), null);
  assert.equal(choiceForSubmit(set({ required: false }), undefined), null);
});

test('a saved result matches its intent by id, by kind, or accepts the default', () => {
  const result = { disposition: 'CUSTOMER_ASSISTED', dispositionId: 'a' };
  assert.equal(resultMatchesIntent(result, { dispositionId: 'a' }), true);
  assert.equal(resultMatchesIntent(result, { dispositionId: 'b' }), false);
  assert.equal(resultMatchesIntent(result, { disposition: 'FOLLOW_UP_REQUIRED' }), false);
  assert.equal(resultMatchesIntent(result, {}), true);
});

test('the saved name follows the UI language and is absent for legacy results', () => {
  const named = { dispositionName: { th: 'โทรกลับ', en: 'Call back' } };
  assert.equal(savedDispositionName(named, 'th'), 'โทรกลับ');
  assert.equal(savedDispositionName(named, 'en'), 'Call back');
  assert.equal(savedDispositionName({ dispositionName: null }, 'en'), null);
  assert.equal(savedDispositionName({}, 'en'), null);
});
