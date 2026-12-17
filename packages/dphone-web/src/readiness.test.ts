import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parts, readiness, readinessTone } from './readiness.js';

const ready = {
  connection: 'ONLINE',
  attached: true,
  sip: 'REGISTERED',
  microphone: 'READY',
} as const;

test('ready only when every part is', () => {
  assert.equal(readiness(ready), 'READY');
  assert.equal(readinessTone('READY'), 'ok');
  assert.deepEqual(new Set(Object.values(parts(ready))), new Set(['ok']));
});

test('the most basic problem is named first', () => {
  const broken = {
    connection: 'STOPPED',
    attached: false,
    sip: 'FAILED',
    microphone: 'DENIED',
  } as const;
  assert.equal(readiness(broken), 'STOPPED');
  assert.equal(readiness({ ...broken, connection: 'RECONNECTING' }), 'CONNECTING');
  assert.equal(readiness({ ...broken, connection: 'ONLINE' }), 'MIC');
  // #1112: not selected for customer work, but the Phone line is registered
  assert.equal(
    readiness({ ...ready, attached: false, sip: 'REGISTERED', microphone: 'READY' }),
    'PHONE_LINE',
  );
  assert.equal(readiness({ ...ready, attached: false, sip: 'UNREGISTERED' }), 'NOT_ATTACHED');
  assert.equal(readiness({ ...ready, sip: 'FAILED' }), 'SIP_FAILED');
  assert.equal(readiness({ ...ready, sip: 'REGISTERING' }), 'SIP');
  assert.equal(readiness({ ...ready, microphone: 'UNKNOWN' }), 'CHECKING_MIC');
});

test('#1112: a Phone line only is never told to select the phone in Workspace', () => {
  const phone = { ...ready, attached: false } as const;
  const only = { agent: false };
  assert.equal(readiness(phone, only), 'PHONE_LINE');
  assert.equal(readiness({ ...phone, sip: 'REGISTERING' }, only), 'SIP');
  assert.equal(readiness({ ...phone, sip: 'FAILED' }, only), 'SIP_FAILED');
  assert.equal(readiness({ ...phone, microphone: 'UNKNOWN' }, only), 'CHECKING_MIC');
  assert.equal(readiness({ ...phone, connection: 'RECONNECTING' }, only), 'CONNECTING');
  // an Agent still is
  assert.equal(readiness({ ...phone, sip: 'REGISTERING' }), 'NOT_ATTACHED');
});

test('#1112 a Phone-only user without a Phone line is told so, not left connecting', () => {
  const online = {
    connection: 'ONLINE',
    attached: false,
    sip: 'UNREGISTERED',
    microphone: 'READY',
  } as const;
  assert.equal(readiness({ ...online, phoneLine: false }, { agent: false }), 'NO_PHONE_LINE');
  assert.equal(readinessTone('NO_PHONE_LINE'), 'bad');
  assert.equal(readiness({ ...online, phoneLine: true }, { agent: false }), 'SIP');
  // an Agent without a Phone line still waits to be selected in Workspace
  assert.equal(readiness({ ...online, phoneLine: false }, { agent: true }), 'NOT_ATTACHED');
});
