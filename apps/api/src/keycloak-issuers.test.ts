import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keycloakIssuers } from './keycloak-issuers.js';

const primary = 'https://console.example.test/auth/realms/dcontact';

test('the primary issuer alone when no additional issuer is set', () => {
  assert.deepEqual(keycloakIssuers({ KEYCLOAK_ISSUER: primary }), [primary]);
  assert.deepEqual(
    keycloakIssuers({ KEYCLOAK_ISSUER: primary, KEYCLOAK_ADDITIONAL_ISSUERS: ' ' }),
    [primary],
  );
});

test('additional issuers are added once, after the primary', () => {
  const phone = 'https://phone.example.test/auth/realms/dcontact';
  assert.deepEqual(
    keycloakIssuers({
      KEYCLOAK_ISSUER: primary,
      KEYCLOAK_ADDITIONAL_ISSUERS: ` ${phone}, ${primary},${phone}`,
    }),
    [primary, phone],
  );
});

test('an additional issuer must be an https realm URL', () => {
  for (const bad of [
    'http://phone.example.test/auth/realms/dcontact',
    'https://phone.example.test/auth',
    'https://phone.example.test/auth/realms/dcontact/',
    'https://phone.example.test/auth/realms/dcontact?x=1',
    'not a url',
  ])
    assert.throws(() =>
      keycloakIssuers({ KEYCLOAK_ISSUER: primary, KEYCLOAK_ADDITIONAL_ISSUERS: bad }),
    );
  assert.throws(() => keycloakIssuers({}));
});
