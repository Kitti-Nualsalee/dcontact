import assert from 'node:assert/strict';
import test from 'node:test';
import { C360WorkAuthError, KeycloakC360TokenIntrospector } from './customer-360-work-auth.js';
import { c360WorkIntrospector } from './customer-360-work-introspection.js';

const PRIMARY = 'https://idp.test/auth/realms/dcontact';
const PHONE = 'https://phone.test/auth/realms/dcontact';

function recorder() {
  const calls: { url: string; headers: Headers }[] = [];
  const request = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({ active: true }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, request };
}

test('the primary issuer is introspected at its public URL without forwarded headers', async () => {
  const { calls, request } = recorder();
  const introspector = c360WorkIntrospector(
    { KEYCLOAK_ISSUER: PRIMARY, KEYCLOAK_ADDITIONAL_ISSUERS: PHONE },
    'c360',
    'secret',
    request,
  );
  assert.equal((await introspector.introspect('t')).active, true);
  assert.equal((await introspector.introspect('t', PRIMARY)).active, true);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      `${PRIMARY}/protocol/openid-connect/token/introspect`,
      `${PRIMARY}/protocol/openid-connect/token/introspect`,
    ],
  );
  assert.equal(calls[0]!.headers.get('x-forwarded-host'), null);
});

test('an additional issuer is refused unless the backchannel is configured', async () => {
  const { calls, request } = recorder();
  const introspector = c360WorkIntrospector(
    { KEYCLOAK_ISSUER: PRIMARY, KEYCLOAK_ADDITIONAL_ISSUERS: PHONE },
    'c360',
    'secret',
    request,
  );
  await assert.rejects(
    introspector.introspect('t', PHONE),
    (error: unknown) => error instanceof C360WorkAuthError && error.status === 401,
  );
  await assert.rejects(introspector.introspect('t', 'https://other.test/realms/dcontact'));
  assert.equal(calls.length, 0);
});

test('an additional issuer goes to Keycloak inside the stack under its own public host', async () => {
  const { calls, request } = recorder();
  const introspector = c360WorkIntrospector(
    {
      KEYCLOAK_ISSUER: PRIMARY,
      KEYCLOAK_ADDITIONAL_ISSUERS: PHONE,
      C360_WORK_KEYCLOAK_BACKCHANNEL_URL: 'http://keycloak:8080/auth/realms/dcontact',
    },
    'c360',
    'secret',
    request,
  );
  assert.equal((await introspector.introspect('t', PHONE)).active, true);
  assert.equal(
    calls[0]!.url,
    'http://keycloak:8080/auth/realms/dcontact/protocol/openid-connect/token/introspect',
  );
  assert.equal(calls[0]!.headers.get('x-forwarded-host'), 'phone.test');
  assert.equal(calls[0]!.headers.get('x-forwarded-proto'), 'https');
  assert.equal(calls[0]!.headers.get('x-forwarded-port'), '443');
});

test('the backchannel must be Keycloak inside the stack for the same realm', () => {
  for (const backchannelUrl of [
    'http://evil.test/auth/realms/dcontact',
    'http://keycloak:8080/auth/realms/other',
    'https://keycloak:8080/auth/realms/dcontact',
  ])
    assert.throws(
      () =>
        new KeycloakC360TokenIntrospector({
          issuer: PHONE,
          clientId: 'c360',
          clientSecret: 'secret',
          backchannelUrl,
        }),
    );
});

test('an alias of another realm path is skipped with a warning, not a failed start', async () => {
  const { calls, request } = recorder();
  const warnings: string[] = [];
  const other = 'https://other.test/realms/dcontact';
  const introspector = c360WorkIntrospector(
    {
      KEYCLOAK_ISSUER: PRIMARY,
      KEYCLOAK_ADDITIONAL_ISSUERS: `${PHONE},${other}`,
      C360_WORK_KEYCLOAK_BACKCHANNEL_URL: 'http://keycloak:8080/auth/realms/dcontact',
    },
    'c360',
    'secret',
    request,
    (line) => warnings.push(line),
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /BACKCHANNEL_REALM_MISMATCH/);
  await assert.rejects(introspector.introspect('t', other));
  assert.equal((await introspector.introspect('t', PHONE)).active, true);
  assert.equal(calls.length, 1);
});

test('the issuer must be https, with or without the backchannel', () => {
  assert.throws(
    () =>
      new KeycloakC360TokenIntrospector({
        issuer: 'http://phone.test/auth/realms/dcontact',
        clientId: 'c360',
        clientSecret: 'secret',
        backchannelUrl: 'http://keycloak:8080/auth/realms/dcontact',
      }),
  );
  assert.throws(
    () =>
      new KeycloakC360TokenIntrospector({
        issuer: 'http://idp.test/auth/realms/dcontact',
        clientId: 'c360',
        clientSecret: 'secret',
      }),
  );
});

test('a public host with a port is named with that port', async () => {
  const { calls, request } = recorder();
  const introspector = new KeycloakC360TokenIntrospector({
    issuer: 'https://phone.test:8443/auth/realms/dcontact',
    clientId: 'c360',
    clientSecret: 'secret',
    backchannelUrl: 'http://keycloak:8080/auth/realms/dcontact',
    fetch: request,
  });
  await introspector.introspect('t');
  assert.equal(calls[0]!.headers.get('x-forwarded-host'), 'phone.test:8443');
  assert.equal(calls[0]!.headers.get('x-forwarded-port'), '8443');
});
