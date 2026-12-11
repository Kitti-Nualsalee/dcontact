import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { displayClaims, MobileSession, SessionError, type TokenStore } from './session.js';

function jwt(claims: Record<string, unknown>) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

async function form(request: IncomingMessage) {
  let text = '';
  for await (const chunk of request) text += chunk;
  return new URLSearchParams(text);
}

async function fakeIssuer() {
  const state = { forms: [] as URLSearchParams[], valid: new Set<string>(), issued: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/dcontact`;
    if (url.pathname.endsWith('/openid-configuration')) {
      response.end(
        JSON.stringify({
          authorization_endpoint: `${base}/protocol/openid-connect/auth`,
          token_endpoint: `${base}/protocol/openid-connect/token`,
          revocation_endpoint: `${base}/protocol/openid-connect/revoke`,
        }),
      );
      return;
    }
    if (url.pathname.endsWith('/token')) {
      const body = await form(request);
      state.forms.push(body);
      if (
        body.get('grant_type') === 'refresh_token' &&
        !state.valid.delete(body.get('refresh_token') ?? '')
      ) {
        response.writeHead(400).end('{"error":"invalid_grant"}');
        return;
      }
      if (body.get('grant_type') === 'authorization_code' && body.get('code') !== 'the-code') {
        response.writeHead(400).end();
        return;
      }
      state.issued += 1;
      const refresh = `refresh-${state.issued}`;
      state.valid.add(refresh);
      response.end(
        JSON.stringify({
          access_token: jwt({ name: 'Agent One', preferred_username: 'agent1' }),
          refresh_token: refresh,
          expires_in: 300,
        }),
      );
      return;
    }
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    issuer: `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/dcontact`,
    state,
    close: () => server.close(),
  };
}

function memory(initial?: string): TokenStore & { value?: string } {
  const store = {
    value: initial,
    load: () => store.value,
    save: (token: string | undefined) => {
      store.value = token;
    },
  };
  return store;
}

const noTimer = () => ({ cancel: () => undefined });

test('completeLogin exchanges the code with the PKCE verifier and reports the user', async () => {
  const issuer = await fakeIssuer();
  const store = memory();
  const sessions: unknown[] = [];
  const session = new MobileSession({
    issuer: issuer.issuer,
    clientId: 'dphone-mobile',
    fetch,
    store,
    setTimer: noTimer,
    onSession: (user) => sessions.push(user),
  });
  try {
    await session.completeLogin({
      code: 'the-code',
      codeVerifier: 'verifier',
      redirectUri: 'app.dcontact.dphone:/oauth',
    });
    const sent = issuer.state.forms[0];
    assert.equal(sent?.get('code_verifier'), 'verifier');
    assert.equal(sent?.get('redirect_uri'), 'app.dcontact.dphone:/oauth');
    assert.equal(store.value, 'refresh-1');
    assert.deepEqual(sessions, [{ name: 'Agent One', username: 'agent1', agent: true }]);
  } finally {
    issuer.close();
  }
});

test('offline at start is not a sign-out; the first refresh that works signs in', async () => {
  const issuer = await fakeIssuer();
  issuer.state.valid.add('stored');
  const store = memory('stored');
  const sessions: unknown[] = [];
  let online = false;
  const session = new MobileSession({
    issuer: issuer.issuer,
    clientId: 'dphone-mobile',
    fetch: (input, init) => (online ? fetch(input, init) : Promise.reject(new Error('offline'))),
    store,
    setTimer: noTimer,
    onSession: (user) => sessions.push(user),
  });
  try {
    assert.equal(await session.restore(), false);
    assert.equal(store.value, 'stored');
    await assert.rejects(
      session.accessToken(),
      (error) => (error as SessionError).code === 'UNAVAILABLE',
    );
    online = true;
    assert.ok(await session.accessToken({ force: true }));
    assert.deepEqual(sessions, [{ name: 'Agent One', username: 'agent1', agent: true }]);
  } finally {
    issuer.close();
  }
});

test('concurrent refreshes share one request; a reused token signs out', async () => {
  const issuer = await fakeIssuer();
  issuer.state.valid.add('stored');
  const store = memory('stored');
  const session = new MobileSession({
    issuer: issuer.issuer,
    clientId: 'dphone-mobile',
    fetch,
    store,
    setTimer: noTimer,
  });
  try {
    const [a, b] = await Promise.all([
      session.accessToken({ force: true }),
      session.accessToken({ force: true }),
    ]);
    assert.equal(a, b);
    assert.equal(issuer.state.forms.length, 1);
    store.value = 'stored';
    assert.equal(await session.accessToken({ force: true }), undefined);
    assert.equal(store.value, undefined);
  } finally {
    issuer.close();
  }
});

test('displayClaims decodes without Buffer and falls back to the username', () => {
  const thaiName = 'สมศรี'; // allow-thai: a Thai display name must decode as UTF-8
  assert.deepEqual(displayClaims(jwt({ preferred_username: 'agent2', name: thaiName })), {
    name: thaiName,
    username: 'agent2',
    agent: true,
  });
  assert.equal(displayClaims('garbage'), undefined);
});

test('displayClaims tells an Agent from a Phone-only user by realm role', () => {
  const user = (roles: string[]) =>
    displayClaims(jwt({ preferred_username: 'u', realm_access: { roles } }))?.agent;
  assert.equal(user(['agent', 'phone.use']), true);
  assert.equal(user(['phone.use']), false);
});
