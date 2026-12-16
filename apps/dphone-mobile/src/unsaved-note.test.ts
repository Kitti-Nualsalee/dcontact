import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UnsavedNote } from './unsaved-note';

function note(text: string) {
  const reported: string[] = [];
  const unsaved = new UnsavedNote((left) => reported.push(left));
  unsaved.write(text);
  return { unsaved, reported };
}

test('a saved note is not reported, whether the screen goes after or before the answer', () => {
  const after = note('done');
  after.unsaved.saveStarted();
  after.unsaved.saveEnded(true);
  after.unsaved.screenGone();
  assert.deepEqual(after.reported, []);

  const before = note('done');
  before.unsaved.saveStarted();
  before.unsaved.screenGone();
  before.unsaved.saveEnded(true);
  assert.deepEqual(before.reported, []);
});

test('a note that was not saved is given back once', () => {
  const closedElsewhere = note('half a note');
  closedElsewhere.unsaved.screenGone();
  assert.deepEqual(closedElsewhere.reported, ['half a note']);

  const failed = note('lost');
  failed.unsaved.saveStarted();
  failed.unsaved.screenGone();
  assert.deepEqual(failed.reported, []);
  failed.unsaved.saveEnded(false);
  assert.deepEqual(failed.reported, ['lost']);

  const failedOnScreen = note('try again');
  failedOnScreen.unsaved.saveStarted();
  failedOnScreen.unsaved.saveEnded(false);
  assert.deepEqual(failedOnScreen.reported, []);
  failedOnScreen.unsaved.screenGone();
  assert.deepEqual(failedOnScreen.reported, ['try again']);
});

test('text typed while the save runs is not taken as saved', () => {
  const { unsaved, reported } = note('first');
  unsaved.saveStarted();
  unsaved.write('first and more');
  unsaved.saveEnded(true);
  unsaved.screenGone();
  assert.deepEqual(reported, ['first and more']);
});

test('an empty note is never reported', () => {
  const { unsaved, reported } = note('');
  unsaved.screenGone();
  assert.deepEqual(reported, []);
});
