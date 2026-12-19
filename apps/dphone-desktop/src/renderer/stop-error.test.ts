import assert from 'node:assert/strict';
import test from 'node:test';
import { nextStopError } from './stop-error';

test('#1340: a stop that succeeds clears the earlier stop error', () => {
  assert.equal(nextStopError('STOP_FAILED', true, true, false), undefined);
});

test('#1340: a failed stop shows busy or failed, and keeps the error when no lease is held', () => {
  assert.equal(nextStopError(undefined, false, true, true), 'WORK_SESSION_BUSY');
  assert.equal(nextStopError(undefined, false, true, false), 'STOP_FAILED');
  assert.equal(nextStopError('OTHER', false, false, false), 'OTHER');
});
