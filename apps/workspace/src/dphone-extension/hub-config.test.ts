import assert from 'node:assert/strict';
import test from 'node:test';
import { extensionManifest, hubUrl, readHubConfig } from './hub-config.js';

const hub = {
  D_PHONE_API_URL: 'https://phone.example/',
  D_PHONE_OIDC_ISSUER: 'https://id.example/realms/dcontact',
};
const workspace = new URL('https://workspace.example');

test('without an API and an issuer the extension stays the one Workspace controls', () => {
  assert.equal(readHubConfig({}), undefined);
  const manifest = extensionManifest({ workspace, hub: undefined });
  assert.deepEqual(manifest.externally_connectable, { matches: ['https://workspace.example/*'] });
  assert.equal('permissions' in manifest, false);
  assert.equal('key' in manifest, false);
});

test('half a configuration or an unsafe address fails the build', () => {
  assert.throws(() => readHubConfig({ D_PHONE_API_URL: hub.D_PHONE_API_URL }));
  assert.throws(() => readHubConfig({ ...hub, D_PHONE_API_URL: 'http://phone.example' }));
  assert.throws(() => readHubConfig({ ...hub, D_PHONE_OIDC_ISSUER: 'https://u:p@id.example' }));
  assert.throws(() => readHubConfig({ ...hub, D_PHONE_OIDC_CLIENT_ID: 'a b' }));
});

test('with a Hub no page or extension may connect, and only the API and Keycloak are reached', () => {
  const config = readHubConfig(hub);
  assert.deepEqual(config, {
    apiUrl: 'https://phone.example',
    issuer: 'https://id.example/realms/dcontact',
    clientId: 'dphone-extension',
  });
  const manifest = extensionManifest({ workspace, hub: config });
  assert.deepEqual(manifest.externally_connectable, { ids: [] });
  assert.deepEqual('permissions' in manifest && manifest.permissions, ['identity', 'storage']);
  const csp = manifest.content_security_policy.extension_pages;
  assert.match(csp, /connect-src wss: \S+ \S+ https:\/\/phone\.example https:\/\/id\.example;/);
});

test('the Hub address follows the API', () => {
  assert.equal(hubUrl('https://a.example/base', '/x'), 'wss://a.example/base/x');
  assert.equal(hubUrl('http://localhost:3000', '/x'), 'ws://localhost:3000/x');
});
