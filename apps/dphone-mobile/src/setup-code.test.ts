import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hubUrl, parseSetupCode, setupHosts } from './setup-code.js';

const code = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    t: 'dphone-setup',
    v: 1,
    api: 'https://api.example.com',
    iss: 'https://id.example.com/realms/dcontact',
    cid: 'dphone-mobile',
    u: 'agent1000@demo.local',
    ...overrides,
  });

test('a Workspace setup code gives the servers and the username', () => {
  assert.deepEqual(parseSetupCode(code(), false), {
    ok: true,
    setup: {
      apiUrl: 'https://api.example.com',
      oidcIssuer: 'https://id.example.com/realms/dcontact',
      oidcClientId: 'dphone-mobile',
      username: 'agent1000@demo.local',
    },
  });
});

test('other QR codes, newer versions and broken fields are refused with a reason', () => {
  assert.deepEqual(parseSetupCode('https://example.com', false), {
    ok: false,
    reason: 'NOT_DPHONE',
  });
  assert.deepEqual(parseSetupCode(code({ t: 'wifi' }), false), { ok: false, reason: 'NOT_DPHONE' });
  assert.deepEqual(parseSetupCode(code({ v: 2 }), false), { ok: false, reason: 'VERSION' });
  assert.deepEqual(parseSetupCode(code({ cid: 'bad client!' }), false), {
    ok: false,
    reason: 'INVALID',
  });
  assert.deepEqual(parseSetupCode(code({ api: 'https://user:pw@api.example.com' }), false), {
    ok: false,
    reason: 'INVALID',
  });
});

test('a username with spaces, line breaks or format characters is refused', () => {
  for (const u of ['agent one', 'agent\n\u0E1D\u0E48\u0E32\u0E22', 'agent\u202Eevil', ''])
    assert.deepEqual(parseSetupCode(code({ u }), false), { ok: false, reason: 'INVALID' });
});

test('setupHosts names both the line server and the sign-in server', () => {
  const result = parseSetupCode(code({ iss: 'https://login.other.example/realms/x' }), false);
  assert.ok(result.ok);
  if (result.ok)
    assert.deepEqual(setupHosts(result.setup), {
      api: 'api.example.com',
      signIn: 'login.other.example',
    });
});

test('plain http only for a loopback dev server in a dev build', () => {
  const dev = code({ api: 'http://localhost:3100', iss: 'http://localhost:8081/realms/dcontact' });
  assert.deepEqual(parseSetupCode(dev, false), { ok: false, reason: 'INSECURE' });
  assert.equal(parseSetupCode(dev, true).ok, true);
  assert.deepEqual(parseSetupCode(code({ api: 'http://10.0.0.5:3000' }), true), {
    ok: false,
    reason: 'INSECURE',
  });
});

test('hubUrl maps the API to the device socket', () => {
  assert.equal(
    hubUrl('https://api.example.com'),
    'wss://api.example.com/api/v1/voice-devices/socket',
  );
  assert.equal(hubUrl('http://localhost:3100'), 'ws://localhost:3100/api/v1/voice-devices/socket');
});
