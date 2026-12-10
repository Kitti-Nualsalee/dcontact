import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkPhoneCall,
  isPhoneCallLeg,
  phoneNumberHash,
  phoneOriginateCommand,
  type PendingPhoneCall,
} from './phone-call-dispatcher.js';

const KEY = 'phone-number-hash-key-for-the-shared-vector';
const TENANT = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000002';
const decidedAt = new Date('2026-12-09T03:00:00.000Z');

function call(overrides: Partial<PendingPhoneCall> = {}): PendingPhoneCall {
  return {
    id: '00000000-0000-4000-8000-0000000000aa',
    tenantId: TENANT,
    userId: USER,
    clientRequestId: 'req-00000001',
    destination: '+66812345678',
    extension: '1001',
    deviceLegUuid: '00000000-0000-4000-8000-0000000000bb',
    remoteLegUuid: '00000000-0000-4000-8000-0000000000cc',
    expiresAt: new Date(decidedAt.getTime() + 60_000),
    decision: 'ALLOW',
    decisionPurpose: 'PHONE_DIRECT',
    decisionSource: 'PHONE',
    decisionActionKey: `phone:${USER}:req-00000001`,
    decisionInputHash: phoneNumberHash(KEY, TENANT, '+66812345678'),
    decidedAt,
    ...overrides,
  };
}

const context = {
  numberHashKey: KEY,
  now: new Date(decidedAt.getTime() + 5_000),
  outbound: { callerId: '021000011', allowedCountryCodes: ['66'] },
};

test('the number HMAC is the same vector Contact Governance pins', () => {
  assert.equal(
    phoneNumberHash(KEY, TENANT, '+66812345678'),
    '10afd4634daff0cff916e3bc779e4229345546b4c1d185bad82aab8f4fd21a7b',
  );
});

test('a fresh ALLOW decision for this user and number may be dialled with the tenant caller ID', () => {
  assert.deepEqual(checkPhoneCall(call(), context), { ok: true, callerId: '021000011' });
});

test('every forged or stale decision is refused', () => {
  const cases: [Partial<PendingPhoneCall>, string][] = [
    [{ decision: 'BLOCK' }, 'DECISION_NOT_ALLOWED'],
    [{ decisionPurpose: 'SERVICE' }, 'DECISION_NOT_PHONE'],
    [{ decisionSource: 'DPHONE_CLICK_TO_CALL' }, 'DECISION_NOT_PHONE'],
    [{ decisionActionKey: 'phone:someone-else:req-00000001' }, 'DECISION_OTHER_USER'],
    [{ clientRequestId: 'req-00000002' }, 'DECISION_OTHER_USER'],
    [{ decidedAt: new Date(decidedAt.getTime() - 60_001) }, 'DECISION_EXPIRED'],
    [{ expiresAt: new Date(decidedAt.getTime() + 1_000) }, 'DECISION_EXPIRED'],
    [{ destination: '+66899999999' }, 'NUMBER_MISMATCH'],
    [{ decisionInputHash: null }, 'NUMBER_MISMATCH'],
    [{ extension: '10a1' }, 'DEVICE_INVALID'],
  ];
  for (const [overrides, reason] of cases)
    assert.deepEqual(checkPhoneCall(call(overrides), context), { ok: false, reason }, reason);
});

test('settings changed since the decision stop the call', () => {
  assert.deepEqual(checkPhoneCall(call(), { ...context, outbound: undefined }), {
    ok: false,
    reason: 'ROUTE_UNAVAILABLE',
  });
  const foreign = call({
    destination: '+6591234567',
    decisionInputHash: phoneNumberHash(KEY, TENANT, '+6591234567'),
  });
  assert.deepEqual(checkPhoneCall(foreign, context), { ok: false, reason: 'NUMBER_NOT_ALLOWED' });
});

test('the originate command rings the device first and shows the tenant number to the person called', () => {
  const command = phoneOriginateCommand({
    call: call(),
    callerId: '021000011',
    sipDomain: 'Demo.DContact.Local',
    dialTemplate: 'sofia/external/{number}@kamailio:5060',
    nodeId: 'node-1',
  });
  assert.match(
    command,
    /^bgapi originate \{[^}]*\}user\/phone-1001@Demo\.DContact\.Local &bridge\(\[/,
  );
  assert.match(command, /\{[^}]*origination_caller_id_number=\+66812345678[^}]*\}/);
  assert.match(command, /\[[^\]]*origination_caller_id_number=021000011[^\]]*\]/);
  assert.match(command, /sip_h_X-DContact-Domain=demo\.dcontact\.local/);
  assert.match(command, /\]sofia\/external\/\+66812345678@kamailio:5060\)$/);
  // both legs are marked, so the event pipeline keeps them out of customer-call routing
  assert.equal(
    command.match(/dcontact_phone_call_id=00000000-0000-4000-8000-0000000000aa/g)?.length,
    2,
  );
  assert.doesNotMatch(command, /\[[^\]]*origination_caller_id_number=1001/);
  // the devices ring as one fork: a fixed uuid on it would ring only the first device
  assert.doesNotMatch(command, /\{[^}]*origination_uuid/);
});

test('only Phone legs are recognised', () => {
  assert.equal(isPhoneCallLeg({ variable_dcontact_phone_call_id: 'x' }), true);
  assert.equal(isPhoneCallLeg({ variable_dcontact_phone_call_id: '' }), false);
  assert.equal(isPhoneCallLeg({}), false);
});
