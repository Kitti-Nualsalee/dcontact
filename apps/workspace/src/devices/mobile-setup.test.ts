import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeMobileSetup, mobileSetupFrom, qrModules } from './mobile-setup.js';

test('the setup code carries addresses and the username, nothing secret', () => {
  const setup = mobileSetupFrom({
    apiUrl: 'https://api.example.com',
    oidcIssuer: 'https://id.example.com/realms/dcontact',
    oidcClientId: 'dphone-mobile',
    username: 'agent1000@demo.local',
  });
  assert.ok(setup);
  assert.deepEqual(JSON.parse(encodeMobileSetup(setup)), {
    t: 'dphone-setup',
    v: 1,
    api: 'https://api.example.com',
    iss: 'https://id.example.com/realms/dcontact',
    cid: 'dphone-mobile',
    u: 'agent1000@demo.local',
  });
});

test('no setup without a username or with an address that is not http(s)', () => {
  const base = {
    apiUrl: 'https://api.example.com',
    oidcIssuer: 'https://id.example.com/realms/dcontact',
    oidcClientId: 'dphone-mobile',
    username: 'agent',
  };
  assert.equal(mobileSetupFrom({ ...base, username: undefined }), undefined);
  assert.equal(mobileSetupFrom({ ...base, apiUrl: 'javascript:alert(1)' }), undefined);
  assert.equal(mobileSetupFrom({ ...base, oidcIssuer: 'not a url' }), undefined);
});

test('the QR matrix is square and has finder patterns in the corners', () => {
  const modules = qrModules('{"t":"dphone-setup"}');
  const size = modules.length;
  assert.ok(size >= 21);
  assert.ok(modules.every((row) => row.length === size));
  for (const [row, column] of [
    [0, 0],
    [0, size - 1],
    [size - 1, 0],
  ] as const)
    assert.equal(modules[row]?.[column], true);
});
