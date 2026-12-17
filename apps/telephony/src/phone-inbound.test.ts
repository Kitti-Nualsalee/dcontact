import assert from 'node:assert/strict';
import test from 'node:test';
import { callerE164 } from '@d-contact/db';
import { phoneVoiceBusy } from '@d-contact/db';
import { inboundDeviceEnd } from './phone-call-outcomes.js';
import {
  decidePhoneInbound,
  phoneInboundOriginateCommand,
  isPhoneInboundCall,
  phoneInboundPark,
  refusalCause,
} from './phone-inbound.js';

const callerUuid = '6f1c2a34-1d2e-4c5b-9a8b-7c6d5e4f3a21';

test('a park on a Phone number from the edge is an inbound Phone call', () => {
  const event = {
    'Event-Name': 'CHANNEL_CREATE',
    'Unique-ID': callerUuid,
    'Caller-Destination-Number': '3001',
    'Caller-Caller-ID-Number': '0810000001',
    variable_domain_name: 'Demo.Example.Test',
    variable_dcontact_phone_inbound: 'true',
  };
  assert.deepEqual(phoneInboundPark(event), {
    callerUuid,
    routeCode: '3001',
    sipDomain: 'demo.example.test',
    callerNumber: '0810000001',
  });
  // only the dialplan of a call that passed the edge sets the marker
  assert.equal(
    phoneInboundPark({ ...event, variable_dcontact_phone_inbound: undefined }),
    undefined,
  );
  // a queue number is customer work
  assert.equal(phoneInboundPark({ ...event, 'Caller-Destination-Number': '2002' }), undefined);
  assert.equal(phoneInboundPark({ ...event, 'Event-Name': 'CHANNEL_HANGUP_COMPLETE' }), undefined);
  assert.equal(phoneInboundPark({ ...event, 'Unique-ID': 'not-a-uuid' }), undefined);
  assert.equal(phoneInboundPark({ ...event, variable_domain_name: 'bad domain' }), undefined);
});

test('the caller is kept in E.164, or not at all when withheld', () => {
  assert.equal(callerE164('0810000001'), '+66810000001');
  assert.equal(callerE164('021000011'), '+6621000011');
  assert.equal(callerE164('66810000001'), '+66810000001');
  assert.equal(callerE164('+14155550100'), '+14155550100');
  assert.equal(callerE164('anonymous'), undefined);
  assert.equal(callerE164('1001'), undefined);
  assert.equal(callerE164(undefined), undefined);
});

test('customer work comes first: a user busy with it or on a Phone call does not ring', () => {
  const route = { userId: 'u1', extension: '1001', active: true };
  assert.deepEqual(decidePhoneInbound({ route, phoneEnabled: true, voiceBusy: false }), {
    ring: true,
    userId: 'u1',
    extension: '1001',
  });
  assert.deepEqual(decidePhoneInbound({ route, phoneEnabled: true, voiceBusy: true }), {
    ring: false,
    reason: 'BUSY',
    userId: 'u1',
    extension: '1001',
  });
  const busy = (state: Partial<Parameters<typeof phoneVoiceBusy>[0]>) =>
    phoneVoiceBusy({ agentState: null, customerWork: false, phoneCallLive: false, ...state });
  assert.equal(busy({}), false);
  for (const state of ['OFFLINE', 'BREAK']) assert.equal(busy({ agentState: state }), false, state);
  for (const state of ['AVAILABLE', 'RESERVED', 'BUSY', 'ACW'])
    assert.equal(busy({ agentState: state }), true, state);
  assert.equal(busy({ customerWork: true }), true);
  assert.equal(busy({ phoneCallLive: true }), true);
});

test('an unknown code is refused; a Phone turned off or a user without a device is a missed call', () => {
  const free = { phoneEnabled: true, voiceBusy: false };
  assert.deepEqual(decidePhoneInbound({ ...free, route: undefined }), {
    ring: false,
    reason: 'NO_ROUTE',
  });
  const route = { userId: 'u1', extension: '1001', active: true };
  assert.equal(
    (decidePhoneInbound({ ...free, route, phoneEnabled: false }) as { reason: string }).reason,
    'PHONE_NOT_AVAILABLE',
  );
  assert.equal(
    (decidePhoneInbound({ ...free, route: { ...route, active: false } }) as { reason: string })
      .reason,
    'PHONE_NOT_AVAILABLE',
  );
  assert.equal(
    (decidePhoneInbound({ ...free, route: { ...route, extension: null } }) as { reason: string })
      .reason,
    'DEVICE_NOT_AVAILABLE',
  );
  assert.equal(refusalCause('NO_ROUTE'), 'UNALLOCATED_NUMBER');
  assert.equal(refusalCause('BUSY'), 'USER_BUSY');
  assert.equal(refusalCause('DEVICE_NOT_AVAILABLE'), 'TEMPORARY_FAILURE');
});

test('the user’s devices ring with the call marked as Phone and park until bridged', () => {
  const command = phoneInboundOriginateCommand({
    callId: 'c1',
    tenantId: 't1',
    nodeId: 'node-a',
    extension: '1001',
    sipDomain: 'demo.example.test',
    callerNumber: '0810000001',
  });
  // one fork rings every device: a fixed origination_uuid would ring only the first one
  assert.match(command, /^bgapi originate \{origination_caller_id_number=/);
  assert.doesNotMatch(command, /origination_uuid/);
  assert.match(command, /origination_caller_id_number=0810000001,/);
  assert.match(command, /dcontact_phone_call_id=c1,/);
  assert.match(command, /originate_timeout=30,/);
  assert.match(command, /\}user\/phone-1001@demo\.example\.test &park\(\)$/);
  // a withheld or odd caller ID is not passed into the variable list
  const withheld = phoneInboundOriginateCommand({
    callId: 'c1',
    tenantId: 't1',
    nodeId: 'node-a',
    extension: '1001',
    sipDomain: 'demo.example.test',
    callerNumber: 'x,evil=1',
  });
  assert.match(withheld, /origination_caller_id_number=anonymous,ignore_display_updates=true,/);
  assert.doesNotMatch(command, /ignore_display_updates/);
  assert.doesNotMatch(withheld, /evil/);
});

test('an inbound call no device answered is declined by the user or missed', () => {
  for (const cause of ['NO_USER_RESPONSE', 'CALL_REJECTED', 'USER_BUSY'])
    assert.deepEqual(inboundDeviceEnd(cause, false), { endedBy: 'USER', callerCause: 'USER_BUSY' });
  assert.deepEqual(inboundDeviceEnd('NO_ANSWER', true), {
    endedBy: 'USER',
    callerCause: 'USER_BUSY',
  });
  for (const cause of ['NO_ANSWER', 'USER_NOT_REGISTERED', 'SUBSCRIBER_ABSENT'])
    assert.deepEqual(inboundDeviceEnd(cause, false), {
      endedBy: 'SYSTEM',
      callerCause: 'NO_ANSWER',
    });
});

test('every event of a call taken on a Phone number is kept out of customer-call routing', () => {
  assert.equal(
    isPhoneInboundCall({
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      variable_dcontact_phone_inbound: 'true',
    }),
    true,
  );
  assert.equal(isPhoneInboundCall({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE' }), false);
});
