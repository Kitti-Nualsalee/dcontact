import assert from 'node:assert/strict';
import test from 'node:test';
import { PlatformProvisioningError } from '@d-contact/shared';
import {
  normalizeVoiceEdgeNumber,
  voiceEdgeNumberInput,
  voiceEdgeRemoval,
  voiceEdgeRouteKind,
  voiceEdgeTenantInput,
  voiceEdgeTrunkInput,
} from './voice-edge-admin.js';

const fields = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof PlatformProvisioningError);
    return error.fieldErrors ?? {};
  }
  assert.fail('expected a validation error');
};

const tenantId = '0b9c5d1e-1111-4222-8333-944455556666';

test('route kinds follow the internal numbers FreeSWITCH accepts from the edge', () => {
  assert.equal(voiceEdgeRouteKind('2000'), 'DIRECT_QUEUE');
  assert.equal(voiceEdgeRouteKind('2001'), 'IVR');
  assert.equal(voiceEdgeRouteKind('2005'), 'MANAGED_QUEUE');
  assert.equal(voiceEdgeRouteKind('3999'), 'PHONE');
  for (const other of ['1999', '2010', '20000', '4000', '1100', ''])
    assert.equal(voiceEdgeRouteKind(other), null);
});

test('numbers accept spaces and dashes and keep digits with an optional plus', () => {
  assert.equal(normalizeVoiceEdgeNumber('02-100 0011'), '021000011');
  assert.equal(normalizeVoiceEdgeNumber('+66 2 100 0011'), '+6621000011');
  assert.equal(normalizeVoiceEdgeNumber('12'), null);
  assert.equal(normalizeVoiceEdgeNumber('02x'), null);
});

test('a trunk needs a name, a provider, an IP, a host, a port and a transport', () => {
  const ok = voiceEdgeTrunkInput({
    name: ' Main ',
    provider: 'Carrier',
    tenantId: '',
    sourceIp: '203.0.113.10',
    host: 'sip.carrier.example',
    port: 5060,
    transport: 'udp',
    enabled: true,
    reason: 'new carrier',
  });
  assert.equal(ok.name, 'Main');
  assert.equal(ok.tenantId, null);
  assert.deepEqual(
    fields(() =>
      voiceEdgeTrunkInput({
        name: '',
        provider: 'x'.repeat(101),
        tenantId: 'nope',
        sourceIp: '300.1.1.1',
        host: 'bad host',
        port: 70000,
        transport: 'tls',
        reason: 'no',
      }),
    ),
    {
      name: 'REQUIRED',
      provider: 'REQUIRED',
      tenantId: 'INVALID',
      sourceIp: 'INVALID',
      host: 'INVALID',
      port: 'INVALID',
      transport: 'INVALID',
      enabled: 'REQUIRED',
      reason: 'REQUIRED',
    },
  );
  assert.equal(
    voiceEdgeTrunkInput({
      name: 'v6',
      provider: 'Carrier',
      sourceIp: '2001:db8::10',
      host: '2001:db8::10',
      port: 5060,
      transport: 'tcp',
      enabled: false,
      reason: 'ipv6 peer',
    }).sourceIp,
    '2001:db8::10',
  );
  for (const sourceIp of ['::::', '1.2.3.4:5', '2001:db8::10/64']) {
    assert.throws(
      () =>
        voiceEdgeTrunkInput({
          name: 'bad',
          provider: 'Carrier',
          sourceIp,
          host: 'sip.example',
          port: 5060,
          transport: 'udp',
          enabled: true,
          reason: 'bad address',
        }),
      (error: PlatformProvisioningError) => error.fieldErrors?.sourceIp === 'INVALID',
      sourceIp,
    );
  }
});

test('a number needs a tenant, a trunk, a known route and a reason', () => {
  assert.deepEqual(
    fields(() => voiceEdgeNumberInput({ routeTo: '1100', enabled: 'yes' })),
    {
      tenantId: 'REQUIRED',
      trunkId: 'REQUIRED',
      routeTo: 'INVALID',
      enabled: 'REQUIRED',
      reason: 'REQUIRED',
    },
  );
  assert.equal(
    voiceEdgeNumberInput({
      tenantId,
      trunkId: 'sim-carrier',
      routeTo: ' 3001 ',
      enabled: true,
      reason: 'phone line',
    }).routeTo,
    '3001',
  );
});

test('tenant ceilings and removals carry the revision the operator saw', () => {
  assert.deepEqual(
    fields(() => voiceEdgeTenantInput({ maxChannels: 0, enabled: true, reason: 'abc' })),
    {
      maxChannels: 'INVALID',
      expectedRevision: 'REQUIRED',
    },
  );
  assert.equal(
    voiceEdgeTenantInput({ maxChannels: 35, enabled: true, reason: 'onboard', expectedRevision: 0 })
      .maxChannels,
    35,
  );
  // a removal always targets an existing row, so revision 0 is not accepted
  assert.deepEqual(
    fields(() => voiceEdgeRemoval({ reason: 'gone', expectedRevision: 0 })),
    {
      expectedRevision: 'REQUIRED',
    },
  );
});
