import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PlatformRollout, type VoiceEdgeAdminService } from '@d-contact/platform-control';
import { PlatformApiModule } from './platform-api.module.js';
import { TEST_NOW, createTestSigner, platformClaims } from './test-tokens.js';

const calls: Array<[string, ...unknown[]]> = [];
const overview = { tenants: [], trunks: [], numbers: [], availableTenants: [], recentChanges: [] };
const fake = new Proxy(
  {},
  {
    // not a thenable: Nest would otherwise await the provider forever
    get: (_target, name: string) =>
      name === 'then'
        ? undefined
        : async (...args: unknown[]) => {
            calls.push([name, ...args]);
            return name === 'changes' ? [] : overview;
          },
  },
) as VoiceEdgeAdminService;

let app: INestApplication;
let baseUrl: string;
const tokens: Record<string, string> = {};

before(async () => {
  const signer = await createTestSigner();
  app = await NestFactory.create(
    PlatformApiModule.register({
      verifier: signer.verifier,
      diagnostics: { write: () => {} },
      clock: () => TEST_NOW,
      rollout: new PlatformRollout(() => ({ enabled: true, allowlist: ['sub-platform_operator'] })),
      voiceEdge: fake,
    }),
    { logger: false },
  );
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
  for (const role of ['platform_operator', 'platform_auditor'] as const)
    tokens[role] = await signer.sign(platformClaims(role));
  tokens.named = await signer.sign(
    platformClaims('platform_operator', { preferred_username: 'trunk-operator' }),
  );
});
after(() => app.close());

const call = (role: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}/api/v1/voice-edge${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tokens[role]}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const trunk = {
  id: 'carrier-a',
  name: 'Carrier A main',
  provider: 'Carrier A',
  tenantId: null,
  sourceIp: '203.0.113.10',
  host: 'sip.carrier.example',
  port: 5060,
  transport: 'udp',
  enabled: true,
  reason: 'new carrier',
};

test('an auditor reads the voice edge but cannot change it', async () => {
  assert.equal((await call('platform_auditor', 'GET', '')).status, 200);
  const denied = await call('platform_auditor', 'POST', '/trunks', trunk);
  assert.equal(denied.status, 403);
  assert.ok(!calls.some(([name]) => name === 'createTrunk'));
});

test('an operator creates a trunk with the subject from the token as the actor', async () => {
  const response = await call('platform_operator', 'POST', '/trunks', trunk);
  assert.equal(response.status, 201);
  const [, id, input, actor] = calls.find(([name]) => name === 'createTrunk')!;
  assert.equal(id, 'carrier-a');
  assert.equal((input as { provider: string }).provider, 'Carrier A');
  assert.equal(actor, 'sub-platform_operator');
});

test('the actor names the operator when the token carries a username, keeping the subject', async () => {
  calls.length = 0;
  const response = await call('named', 'POST', '/trunks', trunk);
  assert.equal(response.status, 201);
  const [, , , actor] = calls.find(([name]) => name === 'createTrunk')!;
  assert.equal(actor, 'trunk-operator (sub-platform_operator)');
});

test('field errors come back together and nothing is written', async () => {
  const before = calls.length;
  const response = await call('platform_operator', 'POST', '/numbers', {
    e164: 'abc',
    routeTo: '1100',
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { fieldErrors?: Record<string, string> };
  assert.equal(body.fieldErrors?.e164, 'INVALID');
  assert.equal(body.fieldErrors?.routeTo, 'INVALID');
  assert.equal(calls.length, before);
});

test('an update needs the revision the operator saw', async () => {
  const missing = await call('platform_operator', 'PUT', '/trunks/carrier-a', trunk);
  assert.equal(missing.status, 400);
  const ok = await call('platform_operator', 'PUT', '/trunks/carrier-a', {
    ...trunk,
    expectedRevision: 3,
  });
  assert.equal(ok.status, 200);
  const [, , , revision] = calls.find(([name]) => name === 'updateTrunk')!;
  assert.equal(revision, 3);
});
