import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DPHONE_MOBILE_CLIENT,
  DPHONE_MOBILE_REDIRECT,
  dphoneMobileClient,
} from './keycloak-dphone-mobile-setup.mjs';

test('creates a public native-app client with PKCE and only the app scheme redirect', () => {
  const mapper = { id: 'from-template', name: 'dcontact-api audience', protocol: 'openid-connect' };
  const client = dphoneMobileClient({ fullScopeAllowed: false, protocolMappers: [mapper] });
  assert.equal(client.clientId, DPHONE_MOBILE_CLIENT);
  assert.equal(client.publicClient, true);
  assert.equal(client.directAccessGrantsEnabled, false);
  assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
  assert.deepEqual(client.redirectUris, [DPHONE_MOBILE_REDIRECT]);
  assert.match(DPHONE_MOBILE_REDIRECT, /^app\.dcontact\.dphone:\//);
  assert.deepEqual(client.webOrigins, []);
  assert.deepEqual(client.protocolMappers, [{ name: mapper.name, protocol: mapper.protocol }]);
});
