import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readIncomingPopup, writeIncomingPopup } from './incoming-popup-preference.js';

test('the popup is on until it is turned off, and the choice is remembered', () => {
  const values = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  });
  assert.equal(readIncomingPopup(storage), true);
  writeIncomingPopup(storage, false);
  assert.equal(readIncomingPopup(storage), false);
  writeIncomingPopup(storage, true);
  assert.equal(readIncomingPopup(storage), true);
});

test('blocked storage leaves the popup on and does not throw', () => {
  const blocked = () => {
    throw new Error('blocked');
  };
  assert.equal(readIncomingPopup(blocked), true);
  assert.doesNotThrow(() => writeIncomingPopup(blocked, false));
});
