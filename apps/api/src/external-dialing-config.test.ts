import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExternalDialing } from './external-dialing-config.js';

test('external dialing is off unless VOICE_EXTERNAL_DIALING is on', () => {
  assert.equal(resolveExternalDialing({}), false);
  assert.equal(resolveExternalDialing({ VOICE_EXTERNAL_DIALING: '' }), false);
  assert.equal(resolveExternalDialing({ VOICE_EXTERNAL_DIALING: 'off' }), false);
  assert.equal(resolveExternalDialing({ VOICE_EXTERNAL_DIALING: 'on' }), true);
  assert.throws(() => resolveExternalDialing({ VOICE_EXTERNAL_DIALING: 'true' }));
});
