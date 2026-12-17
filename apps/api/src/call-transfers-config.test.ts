import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveCallTransfer } from './call-transfers-config.js';

test('call transfer is off unless it is switched on, and a misspelled value stops the start', () => {
  assert.equal(resolveCallTransfer({}), false);
  assert.equal(resolveCallTransfer({ CALL_TRANSFER: 'off' }), false);
  assert.equal(resolveCallTransfer({ CALL_TRANSFER: 'on' }), true);
  assert.throws(() => resolveCallTransfer({ CALL_TRANSFER: 'true' }), /CALL_TRANSFER/);
});
