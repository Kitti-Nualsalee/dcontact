import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  DPHONE_EXTENSION_CLIENT,
  DPHONE_EXTENSION_ID,
  DPHONE_EXTENSION_REDIRECT,
  dphoneExtensionClient,
} from './keycloak-dphone-extension-setup.mjs';

test('creates a public client with PKCE that only answers the extension', () => {
  const mapper = { id: 'from-template', name: 'dcontact-api audience', protocol: 'openid-connect' };
  const client = dphoneExtensionClient({ fullScopeAllowed: false, protocolMappers: [mapper] });
  assert.equal(client.clientId, DPHONE_EXTENSION_CLIENT);
  assert.equal(client.publicClient, true);
  assert.equal(client.directAccessGrantsEnabled, false);
  assert.equal(client.implicitFlowEnabled, false);
  assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
  assert.deepEqual(client.redirectUris, [DPHONE_EXTENSION_REDIRECT]);
  assert.equal(DPHONE_EXTENSION_REDIRECT, `https://${DPHONE_EXTENSION_ID}.chromiumapp.org/`);
  assert.deepEqual(client.webOrigins, [`chrome-extension://${DPHONE_EXTENSION_ID}`]);
  assert.deepEqual(client.protocolMappers, [{ name: mapper.name, protocol: mapper.protocol }]);
  assert.equal(client.fullScopeAllowed, false);
});

test('the ID is the one Chrome derives from the key in the manifest', () => {
  const source = readFileSync('apps/workspace/src/dphone-extension/hub-config.ts', 'utf8');
  const [key] = source.match(/MII[A-Za-z0-9+/=]+/);
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');
  const id = [...digest.slice(0, 32)].map((x) => 'abcdefghijklmnop'[parseInt(x, 16)]).join('');
  assert.equal(id, DPHONE_EXTENSION_ID);
});
