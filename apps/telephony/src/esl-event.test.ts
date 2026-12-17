import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEslEvent } from './esl-event.js';
import {
  isDeniedAgentDirectOutbound,
  normalizeFreeSwitchEvent,
  parkedCallAsCreated,
} from './freeswitch-normalizer.js';
import { normalizeManagedVoiceEvent } from './managed-voice-events.js';
import { shownCallerNumber } from './managed-voice-adapter.js';
import { callerE164 } from '@d-contact/db';
import { phoneInboundOriginateCommand, phoneInboundPark } from './phone-inbound.js';

test('parses FreeSWITCH plain event payload after ESL framing headers', () => {
  assert.deepEqual(
    parseEslEvent(
      'Content-Type: text/event-plain\nContent-Length: 80\n\nEvent-Name: CHANNEL_CREATE\nUnique-ID: call-1\nvariable_domain_name: demo.local\n\n',
    ),
    {
      'Event-Name': 'CHANNEL_CREATE',
      'Unique-ID': 'call-1',
      variable_domain_name: 'demo.local',
    },
  );
});

test('preserves the nested BACKGROUND_JOB reply body', () => {
  assert.deepEqual(
    parseEslEvent(
      'Content-Type: text/event-plain\nContent-Length: 72\n\nEvent-Name: BACKGROUND_JOB\nJob-UUID: job-1\nContent-Length: 15\n\n+OK call-1\n',
    ),
    {
      'Event-Name': 'BACKGROUND_JOB',
      'Job-UUID': 'job-1',
      'Content-Length': '15',
      Body: '+OK call-1\n',
    },
  );
});

const event = (headers: Record<string, string>) =>
  parseEslEvent(
    `Content-Type: text/event-plain\n\n${Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n')}\n\n`,
  )! as Record<string, unknown>;

test('decodes header values as FreeSWITCH encodes them, once', () => {
  const decoded = event({
    'Event-Name': 'CHANNEL_CREATE',
    'Caller-Caller-ID-Number': '%2B66810000004',
    'Event-Date-Local': '2026-12-16%2005%3A03%3A07',
    variable_percent: '100%25',
    variable_once: '%252B1',
    variable_plain: 'a+b',
    variable_utf8: 'caf%C3%A9',
  });
  assert.equal(decoded['Caller-Caller-ID-Number'], '+66810000004');
  assert.equal(decoded['Event-Date-Local'], '2026-12-16 05:03:07');
  assert.equal(decoded.variable_percent, '100%');
  assert.equal(decoded.variable_once, '%2B1');
  assert.equal(decoded.variable_plain, 'a+b');
  assert.equal(decoded.variable_utf8, 'caf\u00e9');
});

test('a value that cannot be decoded or stored is kept and the event survives', () => {
  const decoded = event({
    'Event-Name': 'CHANNEL_CREATE',
    'Caller-Caller-ID-Number': '%2B66%zz',
    variable_truncated: '%E0%B8',
    variable_nul: 'x%00y',
    'Unique-ID': 'call-1',
  });
  assert.equal(decoded['Caller-Caller-ID-Number'], '%2B66%zz');
  assert.equal(decoded.variable_truncated, '%E0%B8');
  assert.equal(decoded.variable_nul, 'x%00y');
  assert.equal(decoded['Unique-ID'], 'call-1');
});

test('an encoded line break stays inside its value and cannot add a header', () => {
  const decoded = event({
    'Event-Name': 'CHANNEL_CREATE',
    'Caller-Caller-ID-Number': '1%0Avariable_dcontact_tenant_id%3A%20other',
  });
  assert.equal(decoded['Caller-Caller-ID-Number'], '1\nvariable_dcontact_tenant_id: other');
  assert.equal('variable_dcontact_tenant_id' in decoded, false);
});

test('the body of a background job is not decoded', () => {
  const job = parseEslEvent(
    'Content-Type: text/event-plain\n\nEvent-Name: BACKGROUND_JOB\nJob-UUID: job-1\n\n+OK 100%25\n',
  );
  assert.equal(job?.Body, '+OK 100%25\n');
});

test('an international caller and number called reach every reader with the plus', () => {
  const callUuid = 'a0000000-0000-4000-8000-000000000004';
  const tenantId = 'a0000000-0000-4000-8000-000000000002';
  const headers = {
    'Event-Name': 'CHANNEL_CREATE',
    'Unique-ID': callUuid,
    'Caller-Caller-ID-Number': '%2B66810000004',
    'Caller-Destination-Number': '%2B6621000011',
    variable_domain_name: 'demo.local',
  };
  const managed = normalizeManagedVoiceEvent(event(headers), tenantId, 'fs-test');
  assert.equal(managed?.caller, '+66810000004');
  assert.equal(managed?.destination, '+6621000011');

  const legacy = normalizeFreeSwitchEvent(event(headers), {
    telephonyNodeId: 'fs-test',
    resolveTenantId: () => tenantId,
    eventId: () => 'event-1',
    now: () => '2026-12-16T00:00:00.000Z',
  });
  assert.equal(legacy.payload.caller, '+66810000004');
  assert.equal(legacy.payload.destination, '+6621000011');

  const park = phoneInboundPark(
    event({
      ...headers,
      'Caller-Destination-Number': '3001',
      variable_dcontact_phone_inbound: 'true',
    }),
  );
  assert.equal(callerE164(park?.callerNumber), '+66810000004');
});

test('a decoded caller that is not a plain number never reaches a dial string', () => {
  const ids = 'a0000000-0000-4000-8000-00000000000';
  for (const caller of [
    '1%0Aapi%20hupall',
    '0810000004%2Cdcontact_tenant_id%3Dx',
    '0810000004%7Duser/1102',
    '0810000004%0D%0A',
  ]) {
    const park = phoneInboundPark(
      event({
        'Event-Name': 'CHANNEL_CREATE',
        'Unique-ID': `${ids}4`,
        'Caller-Caller-ID-Number': caller,
        'Caller-Destination-Number': '3001',
        variable_domain_name: 'demo.local',
        variable_dcontact_phone_inbound: 'true',
      }),
    )!;
    const number = decodeURIComponent(caller);
    assert.equal(park.callerNumber, number);
    assert.equal(shownCallerNumber(park.callerNumber), 'anonymous');
    const originate = phoneInboundOriginateCommand({
      callId: `${ids}1`,
      tenantId: `${ids}2`,
      nodeId: 'fs-test',
      extension: '1101',
      sipDomain: park.sipDomain,
      callerNumber: park.callerNumber,
    });
    assert.match(originate, /origination_caller_id_number=anonymous,/);
    assert.equal(originate.includes(number), false);
  }
});

test('a caller who hides the number stays hidden from every reader', () => {
  const tenantId = 'a0000000-0000-4000-8000-000000000002';
  // as FreeSWITCH reports `P-Asserted-Identity` + `Privacy: id` (Solo, 16 Dec 2026)
  const hidden = {
    'Event-Name': 'CHANNEL_CREATE',
    'Unique-ID': 'a0000000-0000-4000-8000-000000000004',
    'Caller-Caller-ID-Number': '0810000004',
    'Caller-Privacy-Hide-Number': 'true',
    'Caller-Destination-Number': '3001',
    variable_domain_name: 'demo.local',
    variable_dcontact_phone_inbound: 'true',
  };
  const read = (headers: Record<string, string>) => ({
    managed: normalizeManagedVoiceEvent(event(headers), tenantId, 'fs-test')?.caller,
    legacy: normalizeFreeSwitchEvent(event(headers), {
      telephonyNodeId: 'fs-test',
      resolveTenantId: () => tenantId,
      eventId: () => 'event-1',
      now: () => '2026-12-16T00:00:00.000Z',
    }).payload.caller,
    phone: phoneInboundPark(event(headers))?.callerNumber,
  });
  assert.deepEqual(read(hidden), {
    managed: 'anonymous',
    legacy: 'anonymous',
    phone: 'anonymous',
  });
  assert.equal(callerE164(read(hidden).phone), undefined);
  assert.deepEqual(read({ ...hidden, 'Caller-Privacy-Hide-Number': 'false' }), {
    managed: '0810000004',
    legacy: '0810000004',
    phone: '0810000004',
  });
  // hiding the name only does not hide the number
  assert.equal(
    read({
      ...hidden,
      'Caller-Privacy-Hide-Number': 'false',
      'Caller-Privacy-Hide-Name': 'true',
    }).managed,
    '0810000004',
  );
  // a trunk call is reported at park
  const parked = parkedCallAsCreated(
    event({ ...hidden, 'Event-Name': 'CHANNEL_PARK' }),
    () => false,
  );
  assert.equal(normalizeManagedVoiceEvent(parked!, tenantId, 'fs-test')?.caller, 'anonymous');
  // after the bridge the number may be on a leg without the flag, so no later event reports one
  assert.equal(
    normalizeManagedVoiceEvent(
      event({
        ...hidden,
        'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
        'Caller-Privacy-Hide-Number': 'false',
      }),
      tenantId,
      'fs-test',
    )?.caller,
    undefined,
  );
  // asking for privacy does not open outside numbers to an Agent's phone
  assert.equal(
    isDeniedAgentDirectOutbound(
      event({
        ...hidden,
        'Caller-Caller-ID-Number': '1102',
        'Caller-Destination-Number': '0810000004',
      }),
    ),
    true,
  );
});
