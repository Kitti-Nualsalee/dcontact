import assert from 'node:assert/strict';
import test from 'node:test';
import { historySteps, type NavigationApi } from './history.js';

const at = (index: number, documents: string) =>
  historySteps({
    currentEntry: index < 0 ? null : { index, sameDocument: true },
    entries: () =>
      [...documents].map((kind, position) => ({ index: position, sameDocument: kind === 's' })),
  } as unknown as NavigationApi);

test('#1187 U7.2 a step is offered only to an entry of this document', () => {
  assert.equal(at(1, 'sss'), 'both');
  assert.equal(at(0, 'ss'), 'forward');
  assert.equal(at(1, 'ss'), 'back');
  assert.equal(at(1, 'os'), 'none', 'the entry before a reload or the sign-in page');
  assert.equal(at(1, 'oso'), 'none');
  assert.equal(at(-1, ''), 'none');
});
