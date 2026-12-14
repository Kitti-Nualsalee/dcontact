import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actorLabel,
  EMPTY_NUMBER,
  EMPTY_TRUNK,
  canRemoveTrunk,
  edgeTenantBody,
  numberBody,
  routeKindOf,
  routeToOf,
  trunkBody,
  trunksForTenant,
  validateEdgeTenantDraft,
  validateNumberDraft,
  validateTrunkDraft,
  voiceEdgeServerErrors,
  type VoiceEdgeTrunk,
} from './voice-edge-model.js';

const tenantA = '00000000-0000-4000-8000-00000000000a';
const tenantB = '00000000-0000-4000-8000-00000000000b';
const trunk = (
  id: string,
  tenantId: string | null,
  extra: Partial<VoiceEdgeTrunk> = {},
): VoiceEdgeTrunk => ({
  id,
  name: id,
  provider: 'Carrier',
  sipDomain: tenantId ? `${tenantId}.sip` : null,
  tenant: tenantId ? { tenantId, tenantName: 'T', tenantSlug: 't' } : null,
  sourceIp: '203.0.113.1',
  host: 'sip.example',
  port: 5060,
  transport: 'udp',
  enabled: true,
  revision: 1,
  updatedAt: '2026-12-13T00:00:00.000Z',
  numberCount: 0,
  ...extra,
});
const trunks = [trunk('own-a', tenantA), trunk('own-b', tenantB), trunk('shared', null)];

test('routes map to the internal numbers the edge accepts', () => {
  assert.equal(routeKindOf('2000'), 'DIRECT_QUEUE');
  assert.equal(routeKindOf('2009'), 'MANAGED_QUEUE');
  assert.equal(routeKindOf('3000'), 'PHONE');
  assert.equal(routeKindOf('2010'), null);
  assert.equal(routeToOf({ routeKind: 'IVR', routeCode: '3001' }), '2001');
  assert.equal(routeToOf({ routeKind: 'PHONE', routeCode: ' 3001 ' }), '3001');
});

test('a new trunk needs an ID, a name, a provider, an IP, a host and a port', () => {
  assert.deepEqual(Object.keys(validateTrunkDraft(EMPTY_TRUNK, true)).sort(), [
    'host',
    'id',
    'name',
    'provider',
    'reason',
    'sourceIp',
  ]);
  const draft = {
    ...EMPTY_TRUNK,
    id: 'ais-main',
    name: 'AIS main',
    provider: 'AIS',
    sourceIp: '203.0.113.10',
    host: 'sip.ais.example',
    reason: 'new carrier',
  };
  assert.deepEqual(validateTrunkDraft(draft, true), {});
  assert.equal(
    validateTrunkDraft({ ...draft, port: '70000' }, true).port,
    'voiceEdge.invalid.port',
  );
  // an existing trunk keeps its ID, so the ID is not checked again
  assert.deepEqual(validateTrunkDraft({ ...draft, id: 'Bad ID' }, false), {});
  assert.deepEqual(trunkBody(draft), {
    id: 'ais-main',
    name: 'AIS main',
    provider: 'AIS',
    tenantId: null,
    sourceIp: '203.0.113.10',
    host: 'sip.ais.example',
    port: 5060,
    transport: 'udp',
    enabled: true,
    reason: 'new carrier',
  });
  assert.equal((trunkBody(draft, 4) as { expectedRevision?: number }).expectedRevision, 4);
  assert.equal('id' in trunkBody(draft, 4), false);
});

test('a number may use shared trunks and its own tenant trunks only', () => {
  assert.deepEqual(
    trunksForTenant(trunks, tenantA).map((item) => item.id),
    ['own-a', 'shared'],
  );
  const draft = {
    ...EMPTY_NUMBER,
    e164: '02-100 0011',
    tenantId: tenantA,
    trunkId: 'own-b',
    reason: 'new DID',
  };
  assert.equal(
    validateNumberDraft(draft, true, trunks).trunkId,
    'voiceEdge.invalid.trunkOtherTenant',
  );
  assert.deepEqual(validateNumberDraft({ ...draft, trunkId: 'shared' }, true, trunks), {});
  assert.equal(
    validateNumberDraft(
      { ...draft, trunkId: 'shared', routeKind: 'PHONE', routeCode: '2002' },
      true,
      trunks,
    ).routeCode,
    'voiceEdge.invalid.routePhone',
  );
  assert.deepEqual(
    numberBody({ ...draft, trunkId: 'shared', routeKind: 'MANAGED_QUEUE', routeCode: '2003' }),
    {
      e164: '021000011',
      tenantId: tenantA,
      trunkId: 'shared',
      routeTo: '2003',
      enabled: true,
      reason: 'new DID',
    },
  );
});

test('tenant ceilings are whole numbers from 1 to 10000', () => {
  const draft = { tenantId: tenantA, maxChannels: '0', enabled: true, reason: 'onboard' };
  assert.equal(validateEdgeTenantDraft(draft).maxChannels, 'voiceEdge.invalid.maxChannels');
  assert.deepEqual(validateEdgeTenantDraft({ ...draft, maxChannels: '35' }), {});
  assert.deepEqual(edgeTenantBody({ ...draft, maxChannels: '35' }, 0), {
    maxChannels: 35,
    enabled: true,
    reason: 'onboard',
    expectedRevision: 0,
  });
});

test('server field errors become messages on the matching fields', () => {
  assert.deepEqual(
    voiceEdgeServerErrors({
      sourceIp: 'TAKEN',
      routeTo: 'INVALID',
      enabled: 'MUST_BE_OFF',
      other: 'X',
    }),
    {
      sourceIp: 'voiceEdge.server.sourceIpTaken',
      routeCode: 'voiceEdge.invalid.routeManaged',
      enabled: 'voiceEdge.server.mustBeOff',
    },
  );
});

test('a trunk can be removed only when it is off and has no numbers', () => {
  assert.equal(canRemoveTrunk(trunk('x', null)), false);
  assert.equal(canRemoveTrunk(trunk('x', null, { enabled: false, numberCount: 1 })), false);
  assert.equal(canRemoveTrunk(trunk('x', null, { enabled: false })), true);
});

test('#1194 the change list says "you" for the operator and shortens other subjects', () => {
  const me = 'd6aa814d-b65b-4a4b-880b-b3fa11d06b06';
  assert.deepEqual(actorLabel(me, me), { self: true, short: '' });
  assert.deepEqual(actorLabel('ed73b1c8-c0d5-4b9b-89dc-07c82a1c9d33', me), {
    self: false,
    short: '…2a1c9d33',
  });
  assert.deepEqual(actorLabel('voice_edge_owner', me), { self: false, short: 'voice_edge_owner' });
});
