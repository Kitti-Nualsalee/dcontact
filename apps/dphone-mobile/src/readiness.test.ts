import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readiness } from './readiness.js';

const online = {
  connection: 'ONLINE',
  attached: true,
  sip: 'REGISTERED',
  microphone: 'READY',
} as const;

test('a phone holding customer work is ready on its lease', () => {
  assert.deepEqual(readiness(online), { ready: true, phoneLine: false });
  assert.deepEqual(readiness({ ...online, sip: 'REGISTERING' }), {
    ready: false,
    reason: 'sip.REGISTERING',
  });
});

test('a phone not selected for customer work is ready on the Phone line once registered', () => {
  assert.deepEqual(readiness({ ...online, attached: false }), { ready: true, phoneLine: true });
  assert.deepEqual(readiness({ ...online, attached: false, sip: 'UNREGISTERED' }), {
    ready: false,
    reason: 'attach.notAttached',
  });
});

test('the connection and the microphone come first', () => {
  assert.deepEqual(readiness({ ...online, connection: 'STOPPED', stopReason: 'REVOKED' }), {
    ready: false,
    reason: 'connection.stop.REVOKED',
  });
  assert.deepEqual(readiness({ ...online, attached: false, microphone: 'DENIED' }), {
    ready: false,
    reason: 'mic.DENIED',
  });
});
