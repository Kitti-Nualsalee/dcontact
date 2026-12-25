import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isDeniedAgentDirectOutbound,
  isLoopbackHelperLeg,
  normalizeFreeSwitchEvent,
  parkedCallAsCreated,
} from './freeswitch-normalizer.js';

test('filters agent direct outbound denied by the FreeSWITCH dialplan', () => {
  assert.equal(
    isDeniedAgentDirectOutbound({
      'Caller-Caller-ID-Number': '1000',
      'Caller-Destination-Number': '0812345678',
    }),
    true,
  );
  assert.equal(
    isDeniedAgentDirectOutbound({
      'Caller-Caller-ID-Number': '1000',
      'Caller-Destination-Number': '0812345678',
      variable_dcontact_delivery_id: 'delivery_opaque_1',
    }),
    false,
  );
  assert.equal(
    isDeniedAgentDirectOutbound({
      'Caller-Caller-ID-Number': '1000',
      'Caller-Destination-Number': '1001',
    }),
    false,
  );
});

test('#1086 the Agent leg of a managed offer is not a denied direct outbound, even with a 1xxx customer caller ID', () => {
  // as captured on Solo: callback/Outbound Preview to test customer 1990, answered by a WebRTC D-Phone
  const agentLeg = {
    'Event-Name': 'CHANNEL_ANSWER',
    'Caller-Caller-ID-Number': '1990',
    'Caller-Destination-Number': '9vs65ali',
  };
  assert.equal(isDeniedAgentDirectOutbound(agentLeg), true);
  assert.equal(
    isDeniedAgentDirectOutbound({ ...agentLeg, variable_dcontact_offer_id: 'offer-1' }),
    false,
  );
});

test('the B leg of a loopback (a UAT test customer) is not a call of its own; the A leg is', () => {
  const copied = {
    'Event-Name': 'CHANNEL_CREATE',
    'Caller-Caller-ID-Number': '1001',
    'Caller-Destination-Number': '1990',
    variable_dcontact_call_uuid: 'call-1',
    variable_dcontact_tenant_id: 'tenant-1',
  };
  assert.equal(isLoopbackHelperLeg({ ...copied, variable_loopback_leg: 'B' }), true);
  assert.equal(isLoopbackHelperLeg({ ...copied, variable_loopback_leg: 'A' }), false);
  assert.equal(isLoopbackHelperLeg(copied), false);
});

test('CHANNEL_CREATE becomes a tenant-bound vendor-neutral call.created envelope', () => {
  const normalized = normalizeFreeSwitchEvent(
    {
      'Event-Name': 'CHANNEL_CREATE',
      'Unique-ID': 'call-100',
      'Caller-Caller-ID-Number': '1002',
      'Caller-Destination-Number': '2000',
      variable_domain_name: 'dcontact.local',
    },
    {
      resolveTenantId: (sipDomain) => (sipDomain === 'dcontact.local' ? 'tenant-demo' : undefined),
      telephonyNodeId: 'fs-bkk-02',
      eventId: () => 'event-100',
      now: () => '2026-09-04T05:00:00.000Z',
    },
  );

  assert.deepEqual(normalized, {
    eventId: 'event-100',
    type: 'call.created',
    tenantId: 'tenant-demo',
    occurredAt: '2026-09-04T05:00:00.000Z',
    correlationId: 'call-100',
    orderingKey: 'call-100',
    payload: {
      callUuid: 'call-100',
      vendor: 'freeswitch',
      telephonyNodeId: 'fs-bkk-02',
      caller: '1002',
      destination: '2000',
    },
  });
});

test('CHANNEL_BRIDGE reports media active against the original parked call UUID', () => {
  const normalized = normalizeFreeSwitchEvent(
    {
      'Event-Name': 'CHANNEL_BRIDGE',
      'Unique-ID': 'agent-leg-200',
      'Bridge-A-Unique-ID': 'call-100',
      'Caller-Caller-ID-Number': '1002',
      'Caller-Destination-Number': '2000',
      variable_domain_name: 'dcontact.local',
    },
    {
      resolveTenantId: () => 'tenant-demo',
      telephonyNodeId: 'fs-bkk-02',
      eventId: () => 'event-bridge',
      now: () => '2026-09-04T05:00:01.000Z',
    },
  );
  assert.equal(normalized.type, 'call.answered');
  assert.equal(normalized.payload.callUuid, 'call-100');
  assert.equal(normalized.orderingKey, 'call-100');
});

test('outbound events preserve only opaque delivery correlation metadata', () => {
  const normalized = normalizeFreeSwitchEvent(
    {
      'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
      'Unique-ID': 'call-voice-1',
      'Caller-Caller-ID-Number': '1001',
      'Caller-Destination-Number': 'external',
      variable_domain_name: 'dcontact.local',
      variable_dcontact_delivery_id: 'delivery_opaque_1',
      variable_dcontact_provider_request_key: 'provider_opaque_1',
      'Hangup-Cause': 'NO_ANSWER',
    },
    {
      resolveTenantId: () => 'tenant-demo',
      telephonyNodeId: 'fs-bkk-02',
      eventId: () => 'event-hangup',
      now: () => '2026-09-04T05:00:02.000Z',
    },
  );
  assert.equal(normalized.payload.deliveryId, 'delivery_opaque_1');
  assert.equal(normalized.payload.providerRequestKey, 'provider_opaque_1');
  assert.equal(normalized.payload.hangupCause, 'NO_ANSWER');
});

test('DTMF without channel variables resolves the tenant from its original call UUID', () => {
  const normalized = normalizeFreeSwitchEvent(
    {
      'Event-Name': 'DTMF',
      'Unique-ID': 'call-100',
      'Caller-Caller-ID-Number': '1002',
      'Caller-Destination-Number': '2001',
      'DTMF-Digit': '2',
    },
    {
      resolveTenantId: () => 'tenant-demo',
      resolveTenantIdForCall: (callUuid) => (callUuid === 'call-100' ? 'tenant-demo' : undefined),
      telephonyNodeId: 'fs-bkk-02',
      eventId: () => 'event-dtmf',
      now: () => '2026-09-04T05:00:00.000Z',
    },
  );

  assert.equal(normalized.type, 'call.input');
  assert.deepEqual(normalized.payload, {
    callUuid: 'call-100',
    vendor: 'freeswitch',
    telephonyNodeId: 'fs-bkk-02',
    caller: '1002',
    destination: '2001',
    inputMode: 'DTMF',
    inputValue: '2',
  });
});

test('#562: a trunk call whose tenant is unknown at create uses CHANNEL_PARK as call.created exactly once', () => {
  const parked = {
    'Event-Name': 'CHANNEL_PARK',
    'Unique-ID': 'trunk-call-1',
    'Caller-Caller-ID-Number': 'pstn-caller',
    'Caller-Destination-Number': '2000',
    variable_domain_name: 'dcontact.local',
  };
  const created = parkedCallAsCreated(parked, () => false);
  assert.equal(created?.['Event-Name'], 'CHANNEL_CREATE');
  const event = normalizeFreeSwitchEvent(created!, {
    telephonyNodeId: 'node-a',
    resolveTenantId: (domain) => (domain === 'dcontact.local' ? 'tenant-a' : undefined),
    eventId: () => 'event-1',
    now: () => '2026-10-01T00:00:00.000Z',
  });
  assert.equal(event.type, 'call.created');
  assert.equal(event.tenantId, 'tenant-a');
  assert.equal(event.payload.callUuid, 'trunk-call-1');

  // A call that already emitted call.created at create (e.g. via the directory) is not repeated
  assert.equal(
    parkedCallAsCreated(parked, (uuid) => uuid === 'trunk-call-1'),
    undefined,
  );
  assert.equal(
    parkedCallAsCreated({ ...parked, 'Event-Name': 'CHANNEL_CREATE' }, () => false),
    undefined,
  );
  assert.equal(
    parkedCallAsCreated({ ...parked, 'Unique-ID': ' ' }, () => false),
    undefined,
  );
});

test('the end of an outbound call says why the customer leg was not bridged', () => {
  const hangup = (variables: Record<string, string>) =>
    normalizeFreeSwitchEvent(
      {
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Unique-ID': 'call-voice-1',
        'Caller-Caller-ID-Number': '1001',
        'Caller-Destination-Number': 'external',
        variable_domain_name: 'dcontact.local',
        // what FreeSWITCH reports on the Agent leg when the customer did not answer
        'Hangup-Cause': 'NORMAL_CLEARING',
        ...variables,
      },
      {
        resolveTenantId: () => 'tenant-demo',
        telephonyNodeId: 'fs-bkk-02',
        eventId: () => 'event-hangup',
        now: () => '2026-12-25T05:00:02.000Z',
      },
    ).payload;
  const outbound = { variable_dcontact_delivery_id: 'delivery_opaque_1' };
  const missed = hangup({ ...outbound, variable_originate_disposition: 'NO_ANSWER' });
  assert.equal(missed.bridgeCause, 'NO_ANSWER');
  assert.equal(missed.hangupCause, 'NORMAL_CLEARING');
  assert.ok(!('bridgeCause' in hangup({ ...outbound, variable_originate_disposition: 'SUCCESS' })));
  assert.ok(!('bridgeCause' in hangup(outbound)));
  assert.ok(!('bridgeCause' in hangup({ variable_originate_disposition: 'NO_ANSWER' })));
});
