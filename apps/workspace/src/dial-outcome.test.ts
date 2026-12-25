import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dialOutcomeKey, readDialOutcome } from './dial-outcome.js';

test('the outcome the server knows is used; anything else is a call that was not connected', async () => {
  const says = (outcome: string | null) => ({ dialOutcome: async () => outcome });
  assert.equal(await readDialOutcome(says('NO_ANSWER'), 'i1'), 'no_answer');
  assert.equal(await readDialOutcome(says('BUSY'), 'i1'), 'busy');
  assert.equal(await readDialOutcome(says('SOMETHING_NEW'), 'i1'), 'not_connected');
  assert.equal(await readDialOutcome(says(null), 'i1'), 'not_connected');
  assert.equal(await readDialOutcome({}, 'i1'), 'not_connected');
  const failing = { dialOutcome: () => Promise.reject(new Error('404')) };
  assert.equal(await readDialOutcome(failing, 'i1'), 'not_connected');
  const silent = { dialOutcome: () => new Promise<string>(() => undefined) };
  assert.equal(await readDialOutcome(silent, 'i1', 5), 'not_connected');
});

test('an Agent who hung up is not told that the customer did something', () => {
  assert.equal(dialOutcomeKey('cancelled'), 'dial.notConnected');
  assert.equal(dialOutcomeKey('busy'), 'dial.busy');
});
