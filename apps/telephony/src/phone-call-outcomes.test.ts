import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceEnd, phoneLegEvent, remoteEndedBy } from './phone-call-outcomes.js';

const tenantId = '00000000-0000-4000-8000-000000000001';
const callId = '00000000-0000-4000-8000-000000000002';
const leg = '00000000-0000-4000-8000-000000000003';
const base = {
  variable_dcontact_phone_call_id: callId,
  variable_dcontact_tenant_id: tenantId,
  'Unique-ID': leg,
};

test('reads the answer and hangup of a Phone leg', () => {
  assert.deepEqual(phoneLegEvent({ ...base, 'Event-Name': 'CHANNEL_ANSWER' }), {
    kind: 'answer',
    tenantId,
    callId,
    legUuid: leg,
  });
  assert.deepEqual(
    phoneLegEvent({
      ...base,
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      'Hangup-Cause': 'NORMAL_CLEARING',
      variable_sip_hangup_disposition: 'recv_bye',
    }),
    {
      kind: 'hangup',
      tenantId,
      callId,
      legUuid: leg,
      cause: 'NORMAL_CLEARING',
      farEndHungUp: true,
    },
  );
});

test('ignores other events and malformed values, and never stores an odd cause', () => {
  assert.equal(phoneLegEvent({ ...base, 'Event-Name': 'CHANNEL_CREATE' }), undefined);
  assert.equal(
    phoneLegEvent({ ...base, 'Event-Name': 'CHANNEL_ANSWER', 'Unique-ID': 'x; drop' }),
    undefined,
  );
  assert.equal(
    phoneLegEvent({ ...base, 'Event-Name': 'CHANNEL_ANSWER', variable_dcontact_tenant_id: 1 }),
    undefined,
  );
  const event = phoneLegEvent({
    ...base,
    'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
    'Hangup-Cause': "x'; --",
  });
  assert.equal(event?.kind === 'hangup' && event.cause, 'UNKNOWN');
});

test('who ended a call', () => {
  const ended = (input: Partial<Parameters<typeof remoteEndedBy>[0]>) =>
    remoteEndedBy({
      answered: false,
      hangupRequested: false,
      cause: 'NORMAL_CLEARING',
      farEndHungUp: false,
      ...input,
    });
  assert.equal(ended({ hangupRequested: true, answered: true, farEndHungUp: true }), 'USER');
  assert.equal(ended({ answered: true, farEndHungUp: true }), 'REMOTE');
  assert.equal(ended({ answered: true }), 'USER');
  assert.equal(ended({ answered: true, cause: 'MEDIA_TIMEOUT' }), 'SYSTEM');
  assert.equal(ended({ cause: 'ORIGINATOR_CANCEL' }), 'USER');
  assert.equal(ended({ cause: 'USER_BUSY' }), 'REMOTE');
  assert.equal(ended({ cause: 'NO_ANSWER' }), 'REMOTE');
  assert.equal(ended({ cause: 'NORMAL_TEMPORARY_FAILURE' }), 'SYSTEM');
});

test('the end of a call whose phone never answered is the same from the event or the -ERR', () => {
  assert.deepEqual(deviceEnd('CALL_REJECTED', false), { status: 'ENDED', endedBy: 'USER' });
  assert.deepEqual(deviceEnd('NORMAL_CLEARING', true), { status: 'ENDED', endedBy: 'USER' });
  // the D-Phone apps decline with 480 (found on Solo)
  assert.deepEqual(deviceEnd('NO_USER_RESPONSE', false), { status: 'ENDED', endedBy: 'USER' });
  assert.deepEqual(deviceEnd('USER_NOT_REGISTERED', false), {
    status: 'FAILED',
    reason: 'ORIGINATE_USER_NOT_REGISTERED',
  });
  assert.deepEqual(deviceEnd('NO_ANSWER', false), {
    status: 'FAILED',
    reason: 'ORIGINATE_NO_ANSWER',
  });
});
