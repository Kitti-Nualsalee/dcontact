import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { displayClaims, OidcError, OidcSession, pkcePair, type RefreshTokenStore } from './oidc.js';
import { hubUrl, resolveConfig, serverUrl } from './config.js';

function jwt(claims: Record<string, unknown>) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

async function body(request: IncomingMessage) {
  let text = '';
  for await (const chunk of request) text += chunk;
  return new URLSearchParams(text);
}

/** a minimal Keycloak: discovery, token endpoint with rotating refresh tokens, revocation */
async function fakeIssuer() {
  const state = {
    authorizeParams: undefined as URLSearchParams | undefined,
    tokenForms: [] as URLSearchParams[],
    revoked: [] as string[],
    validRefresh: new Set<string>(),
    issued: 0,
    failRefresh: false,
    username: 'agent1',
    nextRefresh: undefined as string | undefined,
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/dcontact`;
    if (url.pathname === '/realms/dcontact/.well-known/openid-configuration') {
      response.setHeader('content-type', 'application/json');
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
      const form = await body(request);
      state.tokenForms.push(form);
      const grant = form.get('grant_type');
      if (grant === 'refresh_token') {
        const token = form.get('refresh_token') ?? '';
        if (state.failRefresh || !state.validRefresh.delete(token)) {
          response.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
      } else if (grant === 'authorization_code') {
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (
          form.get('code') !== 'the-code' ||
          challenge !== state.authorizeParams?.get('code_challenge')
        ) {
          response.writeHead(400).end();
          return;
        }
      }
      state.issued += 1;
      const refresh = state.nextRefresh ?? `refresh-${state.issued}`;
      state.nextRefresh = undefined;
      state.validRefresh.add(refresh);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          access_token: jwt({
            name: 'Agent One',
            preferred_username: state.username,
            n: state.issued,
          }),
          refresh_token: refresh,
          expires_in: 300,
        }),
      );
      return;
    }
    if (url.pathname.endsWith('/revoke')) {
      state.revoked.push((await body(request)).get('token') ?? '');
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/dcontact`;
  return { issuer, state, close: () => server.close() };
}

function memoryStore(initial?: string): RefreshTokenStore & { value?: string } {
  const store = {
    value: initial,
    load: () => store.value,
    save: (token: string | undefined) => {
      store.value = token;
    },
  };
  return store;
}

/** stands in for the system browser: follows the authorize URL straight to the loopback redirect */
function browser(issuerState: { authorizeParams?: URLSearchParams }, override?: (url: URL) => URL) {
  return async (href: string) => {
    const url = new URL(href);
    issuerState.authorizeParams = url.searchParams;
    let redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
    redirect.searchParams.set('code', 'the-code');
    redirect.searchParams.set('state', url.searchParams.get('state') ?? '');
    if (override) redirect = override(redirect);
    void fetch(redirect).catch(() => undefined);
  };
}

test('PKCE challenge is the S256 hash of the verifier', () => {
  const { verifier, challenge } = pkcePair();
  assert.ok(verifier.length >= 43);
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
});

test('login runs the code flow on a loopback redirect, stores the refresh token and reports the user', async () => {
  const issuer = await fakeIssuer();
  const store = memoryStore();
  const sessions: unknown[] = [];
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch,
    openExternal: browser(issuer.state),
    store,
    callbackPage: (result) => `<p>${result}</p>`,
    onSession: (user) => sessions.push(user),
  });
  try {
    await session.login();
    const params = issuer.state.authorizeParams;
    assert.equal(params?.get('code_challenge_method'), 'S256');
    assert.equal(params?.get('client_id'), 'dphone-desktop');
    assert.match(params?.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.equal(store.value, 'refresh-1');
    assert.deepEqual(sessions, [{ name: 'Agent One', username: 'agent1', agent: true }]);
    assert.ok(await session.accessToken());
  } finally {
    await session.logout();
    issuer.close();
  }
});

test('a redirect with the wrong state is ignored and the real one still signs in', async () => {
  const issuer = await fakeIssuer();
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch,
    openExternal: async (href) => {
      const forged = new URL(new URL(href).searchParams.get('redirect_uri') ?? '');
      forged.searchParams.set('code', 'forged-code');
      forged.searchParams.set('state', 'forged');
      await fetch(forged).catch(() => undefined);
      await browser(issuer.state)(href);
    },
    store: memoryStore(),
    callbackPage: (result) => result,
  });
  try {
    await session.login();
    assert.equal(issuer.state.tokenForms.length, 1);
    assert.equal(issuer.state.tokenForms[0]?.get('code'), 'the-code');
  } finally {
    issuer.close();
  }
});

test('offline at start: restore fails without signing out, the retry signs in and reports the user', async () => {
  const issuer = await fakeIssuer();
  issuer.state.validRefresh.add('stored');
  const store = memoryStore('stored');
  const sessions: unknown[] = [];
  let online = false;
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch: (input, init) => (online ? fetch(input, init) : Promise.reject(new Error('offline'))),
    openExternal: async () => undefined,
    store,
    callbackPage: () => '',
    onSession: (user) => sessions.push(user),
    setTimer: () => ({ cancel: () => undefined }),
  });
  try {
    assert.equal(await session.restore(), false);
    assert.equal(store.value, 'stored');
    await assert.rejects(
      session.accessToken(),
      (error) => (error as OidcError).code === 'UNAVAILABLE',
    );
    online = true;
    assert.ok(await session.accessToken({ force: true }));
    assert.deepEqual(sessions, [{ name: 'Agent One', username: 'agent1', agent: true }]);
  } finally {
    issuer.close();
  }
});

test('a refresh answer that arrives after sign-out is thrown away', async () => {
  const issuer = await fakeIssuer();
  issuer.state.validRefresh.add('stored');
  const store = memoryStore('stored');
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch: async (input, init) => {
      if (String(input).endsWith('/token')) await gate;
      return fetch(input, init);
    },
    openExternal: async () => undefined,
    store,
    callbackPage: () => '',
  });
  try {
    const pending = session.accessToken({ force: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await session.logout();
    release();
    assert.equal(await pending, undefined);
    assert.equal(store.value, undefined);
  } finally {
    issuer.close();
  }
});

test('concurrent forced refreshes share one request and store the rotated token', async () => {
  const issuer = await fakeIssuer();
  issuer.state.validRefresh.add('stored');
  const store = memoryStore('stored');
  const refreshed: string[] = [];
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch,
    openExternal: async () => undefined,
    store,
    callbackPage: () => '',
    onAccessToken: (token) => refreshed.push(token),
  });
  try {
    const [a, b] = await Promise.all([
      session.accessToken({ force: true }),
      session.accessToken({ force: true }),
    ]);
    assert.equal(a, b);
    assert.equal(
      issuer.state.tokenForms.filter((form) => form.get('grant_type') === 'refresh_token').length,
      1,
    );
    assert.equal(store.value, 'refresh-1');
    assert.equal(refreshed.length, 1);
    assert.deepEqual(session.user(), { name: 'Agent One', username: 'agent1', agent: true });
  } finally {
    issuer.close();
  }
});

test('an invalid_grant on refresh signs out and clears the stored token', async () => {
  const issuer = await fakeIssuer();
  const store = memoryStore('reused-token');
  const sessions: unknown[] = [];
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch,
    openExternal: async () => undefined,
    store,
    callbackPage: () => '',
    onSession: (user) => sessions.push(user),
  });
  try {
    assert.equal(await session.restore(), false);
    assert.equal(store.value, undefined);
    assert.deepEqual(sessions, [undefined]);
  } finally {
    issuer.close();
  }
});

/** a signed-in app whose refresh token Keycloak refuses; `browser` answers the sign-in the app opens by itself */
async function lostSession(
  options: {
    busy?: () => boolean;
    onLostDuringCall?: () => void;
    open?: (issuer: Awaited<ReturnType<typeof fakeIssuer>>, href: string) => Promise<void>;
    refreshToken?: string;
  } = {},
) {
  const issuer = await fakeIssuer();
  issuer.state.validRefresh.add('stored');
  if (options.refreshToken) issuer.state.nextRefresh = options.refreshToken;
  const store = memoryStore('stored');
  const sessions: unknown[] = [];
  const opened: { prompt: string | null; background: boolean | undefined }[] = [];
  const clock = { now: Date.now() };
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch,
    openExternal: async (href, page) => {
      opened.push({
        prompt: new URL(href).searchParams.get('prompt'),
        background: page?.background,
      });
      await (options.open ? options.open(issuer, href) : browser(issuer.state)(href));
    },
    store,
    callbackPage: (result) => result,
    onSession: (user) => sessions.push(user),
    busy: options.busy,
    onLostDuringCall: options.onLostDuringCall,
    now: () => clock.now,
    setTimer: () => ({ cancel: () => undefined }),
  });
  assert.equal(await session.restore(), true);
  sessions.length = 0;
  issuer.state.validRefresh.clear();
  clock.now += 240_000;
  return { issuer, store, sessions, opened, clock, session };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

test('#1187 a refused refresh token is replaced from the browser session without signing out', async () => {
  const { issuer, store, sessions, opened, session } = await lostSession();
  try {
    assert.ok(await session.accessToken({ force: true }), 'the access token still works meanwhile');
    await settled();
    assert.deepEqual(opened, [{ prompt: 'none', background: true }]);
    assert.equal(store.value, 'refresh-2');
    assert.deepEqual(sessions, [{ name: 'Agent One', username: 'agent1', agent: true }]);
  } finally {
    issuer.close();
  }
});

test('#1187 during a call the session is not replaced and nobody is signed out until the call ends', async () => {
  let busy = true;
  let told = 0;
  const { issuer, sessions, opened, clock, session } = await lostSession({
    busy: () => busy,
    onLostDuringCall: () => (told += 1),
  });
  try {
    await session.accessToken({ force: true });
    clock.now += 600_000;
    await assert.rejects(
      session.accessToken(),
      (error) => (error as OidcError).code === 'UNAVAILABLE',
    );
    await settled();
    assert.deepEqual(opened, []);
    assert.deepEqual(sessions, []);
    assert.equal(session.user()?.username, 'agent1');
    assert.equal(told, 1);
    assert.equal(session.signInEnded(), true);
    busy = false;
    session.callEnded();
    await settled();
    assert.equal(session.signInEnded(), false);
    assert.equal(opened.length, 1);
    assert.ok(await session.accessToken());
  } finally {
    issuer.close();
  }
});

test('#1187 when the browser has no session either, the app signs out', async () => {
  const { issuer, store, sessions, session } = await lostSession({
    open: async (_issuer, href) => {
      const url = new URL(href);
      const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
      redirect.searchParams.set('error', 'login_required');
      redirect.searchParams.set('state', url.searchParams.get('state') ?? '');
      void fetch(redirect).catch(() => undefined);
    },
  });
  try {
    await session.accessToken({ force: true });
    await settled();
    assert.deepEqual(sessions, [undefined]);
    assert.equal(store.value, undefined);
  } finally {
    issuer.close();
  }
});

test('#1187 another user in the browser never takes over the running app', async () => {
  const { issuer, store, sessions, session } = await lostSession({
    open: async (fake, href) => {
      fake.state.username = 'agent2';
      await browser(fake.state)(href);
    },
  });
  try {
    await session.accessToken({ force: true });
    await settled();
    assert.deepEqual(sessions, [undefined]);
    assert.equal(store.value, undefined);
  } finally {
    issuer.close();
  }
});

test('#1187 past the known end of the session no browser tab opens', async () => {
  const { issuer, sessions, opened, session } = await lostSession({
    refreshToken: jwt({ iat: 1000, exp: 1200 }),
  });
  try {
    assert.equal(await session.accessToken({ force: true }), undefined);
    await settled();
    assert.deepEqual(opened, []);
    assert.deepEqual(sessions, [undefined]);
  } finally {
    issuer.close();
  }
});

test('#1187 a session lost again right after it was replaced asks the user instead of looping', async () => {
  const { issuer, sessions, opened, session } = await lostSession();
  try {
    await session.accessToken({ force: true });
    await settled();
    issuer.state.validRefresh.clear();
    await session.accessToken({ force: true });
    await settled();
    assert.equal(opened.length, 1);
    assert.equal(sessions.at(-1), undefined);
  } finally {
    issuer.close();
  }
});

test('#1187 a stored token refused in the background does not cancel the sign-in the user started', async () => {
  const issuer = await fakeIssuer();
  const store = memoryStore('expired-long-ago');
  let online = false;
  let finishInBrowser: () => Promise<void> = async () => undefined;
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch: (input, init) => (online ? fetch(input, init) : Promise.reject(new Error('offline'))),
    openExternal: async (href) => {
      finishInBrowser = () => browser(issuer.state)(href);
    },
    store,
    callbackPage: (result) => result,
    setTimer: () => ({ cancel: () => undefined }),
  });
  try {
    assert.equal(await session.restore(), false);
    online = true;
    const login = session.login();
    await settled();
    assert.equal(await session.accessToken({ force: true }), undefined);
    await finishInBrowser();
    await login;
    assert.equal(session.user()?.username, 'agent1');
    assert.equal(store.value, 'refresh-1');
  } finally {
    issuer.close();
  }
});

test('#1187 signing out while the app signs in again by itself stays signed out', async () => {
  let finishInBrowser: () => Promise<void> = async () => undefined;
  const { issuer, store, sessions, session } = await lostSession({
    open: async (fake, href) => {
      finishInBrowser = () => browser(fake.state)(href);
    },
  });
  try {
    await session.accessToken({ force: true });
    await settled();
    await session.logout();
    await finishInBrowser();
    await settled();
    assert.deepEqual(sessions, [undefined]);
    assert.equal(store.value, undefined);
  } finally {
    issuer.close();
  }
});

test('#1187 a call that comes in while signing in again fails is not cut', async () => {
  let busy = false;
  const { issuer, sessions, session } = await lostSession({
    busy: () => busy,
    open: async () => {
      busy = true;
      throw new Error('no browser');
    },
  });
  try {
    await session.accessToken({ force: true });
    await settled();
    assert.deepEqual(sessions, []);
    busy = false;
    session.callEnded();
    assert.deepEqual(sessions, [undefined]);
  } finally {
    issuer.close();
  }
});

test('logout revokes the refresh token and forgets it', async () => {
  const issuer = await fakeIssuer();
  issuer.state.validRefresh.add('stored');
  const store = memoryStore('stored');
  const session = new OidcSession({
    issuer: issuer.issuer,
    clientId: 'dphone-desktop',
    fetch,
    openExternal: async () => undefined,
    store,
    callbackPage: () => '',
  });
  try {
    assert.equal(await session.restore(), true);
    await session.logout();
    assert.deepEqual(issuer.state.revoked, ['refresh-1']);
    assert.equal(store.value, undefined);
    assert.equal(await session.accessToken(), undefined);
  } finally {
    issuer.close();
  }
});

test('displayClaims falls back to the username when the name is empty', () => {
  assert.deepEqual(displayClaims(jwt({ preferred_username: 'agent2' })), {
    name: 'agent2',
    username: 'agent2',
    agent: true,
  });
  assert.equal(
    displayClaims(jwt({ preferred_username: 'p', realm_access: { roles: ['phone.use'] } }))?.agent,
    false,
  );
  assert.equal(
    displayClaims(jwt({ preferred_username: 'a', realm_access: { roles: ['agent'] } }))?.agent,
    true,
  );
  assert.equal(displayClaims('not-a-jwt'), undefined);
});

test('config: https or loopback only, env overrides the file, packaged apps need a config', () => {
  assert.equal(serverUrl('https://api.example.com/'), 'https://api.example.com');
  assert.equal(serverUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(serverUrl('http://api.example.com'), undefined);
  assert.equal(serverUrl('https://user:pass@api.example.com'), undefined);
  assert.deepEqual(resolveConfig({}, undefined, true), { ok: false, reason: 'MISSING' });
  const result = resolveConfig(
    { DPHONE_API_URL: 'https://api.example.com' },
    {
      apiUrl: 'https://ignored.example.com',
      oidcIssuer: 'https://id.example.com/realms/dcontact',
      oidcClientId: 'dphone-desktop',
    },
    true,
  );
  assert.deepEqual(result, {
    ok: true,
    config: {
      apiUrl: 'https://api.example.com',
      oidcIssuer: 'https://id.example.com/realms/dcontact',
      oidcClientId: 'dphone-desktop',
    },
  });
  assert.equal(resolveConfig({}, undefined, false).ok, true);
  assert.deepEqual(resolveConfig({ DPHONE_API_URL: 'ftp://x' }, undefined, false), {
    ok: false,
    reason: 'INVALID',
  });
});

test('hubUrl maps the API origin to the device socket', () => {
  assert.equal(
    hubUrl('https://api.example.com'),
    'wss://api.example.com/api/v1/voice-devices/socket',
  );
  assert.equal(hubUrl('http://localhost:3000'), 'ws://localhost:3000/api/v1/voice-devices/socket');
});
