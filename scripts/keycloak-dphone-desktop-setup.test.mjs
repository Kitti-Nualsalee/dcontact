import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DPHONE_DESKTOP_CLIENT,
  DPHONE_DESKTOP_REDIRECT,
  dphoneDesktopClient,
} from './keycloak-dphone-desktop-setup.mjs';

test('creates a public native-app client with PKCE and only the loopback redirect', () => {
  const mapper = { id: 'from-template', name: 'dcontact-api audience', protocol: 'openid-connect' };
  const client = dphoneDesktopClient({ fullScopeAllowed: false, protocolMappers: [mapper] });
  assert.equal(client.clientId, DPHONE_DESKTOP_CLIENT);
  assert.equal(client.publicClient, true);
  assert.equal(client.directAccessGrantsEnabled, false);
  assert.equal(client.implicitFlowEnabled, false);
  assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
  assert.deepEqual(client.redirectUris, [DPHONE_DESKTOP_REDIRECT]);
  assert.match(DPHONE_DESKTOP_REDIRECT, /^http:\/\/127\.0\.0\.1\//);
  assert.deepEqual(client.webOrigins, []);
  assert.deepEqual(client.protocolMappers, [{ name: mapper.name, protocol: mapper.protocol }]);
  assert.equal(client.fullScopeAllowed, false);
});
