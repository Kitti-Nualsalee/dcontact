import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  DeviceClient,
  type DeviceSnapshot,
  type SocketLike,
} from '../../../packages/device-protocol/src/client';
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
  const state = {
    forms: [] as URLSearchParams[],
    valid: new Set<string>(),
    issued: 0,
    refusal: {},
  };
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
        response.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', ...state.refusal }));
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

/** a signed-in app whose refresh token Keycloak refuses from now on */
async function refusedSession(call: { up: boolean }) {
  const issuer = await fakeIssuer();
  issuer.state.valid.add('stored');
  const store = memory('stored');
  const sessions: unknown[] = [];
  const clock = { now: Date.now() };
  const told = { lost: 0 };
  const session = new MobileSession({
    issuer: issuer.issuer,
    clientId: 'dphone-mobile',
    fetch,
    store,
    setTimer: noTimer,
    now: () => clock.now,
    busy: () => call.up,
    onLostDuringCall: () => (told.lost += 1),
    onSession: (user) => sessions.push(user),
  });
  assert.equal(await session.restore(), true);
  sessions.length = 0;
  issuer.state.valid.clear();
  return { issuer, store, sessions, clock, told, session };
}

test('#1187 a refresh token refused during a call signs out only when the call ends', async () => {
  const call = { up: true };
  const { issuer, store, sessions, clock, told, session } = await refusedSession(call);
  try {
    assert.ok(await session.accessToken({ force: true }), 'the access token still works meanwhile');
    assert.deepEqual(sessions, []);
    assert.equal(told.lost, 1);
    assert.equal(session.user()?.username, 'agent1');
    assert.equal(store.value, undefined, 'a refused token is not kept for the next start');
    // `undefined` would tell the device client that the user signed out, and it would drop the call
    clock.now += 600_000;
    for (const force of [false, true])
      await assert.rejects(
        session.accessToken({ force }),
        (error) => (error as SessionError).code === 'UNAVAILABLE',
      );
    assert.equal(issuer.state.forms.length, 2, 'the refused token is not sent again');
    call.up = false;
    session.callEnded();
    assert.deepEqual(sessions, [undefined]);
    assert.equal(await session.accessToken(), undefined);
  } finally {
    issuer.close();
  }
});

test('#1187 the device keeps the call while the Hub turns the ended sign-in away', async () => {
  const call = { up: false };
  const { issuer, sessions, clock, session } = await refusedSession(call);
  const sockets: SocketLike[] = [];
  const retries: (() => void)[] = [];
  let released = 0;
  let snapshot: DeviceSnapshot | undefined;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
  const device = new DeviceClient({
    hubUrl: 'ws://hub.test',
    accessToken: (options) => session.accessToken(options),
    label: 'phone',
    appVersion: '0',
    kind: 'mobile',
    randomId: () => 'request-1',
    sip: {
      configure: async () => undefined,
      register: async () => undefined,
      unregister: async () => {
        released += 1;
      },
      accept: async () => undefined,
      reject: async () => undefined,
      hangup: async () => undefined,
      setMuted: () => undefined,
    },
    microphone: async () => 'READY',
    openSocket: () => {
      const socket: SocketLike = {
        readyState: 1,
        send: () => undefined,
        close: (code = 1000) => socket.onclose?.({ code }),
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      sockets.push(socket);
      return socket;
    },
    timers: {
      setTimeout: (fn) => retries.push(fn),
      clearTimeout: () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
    onChange: (next) => {
      snapshot = next;
      const wasUp = call.up;
      call.up = next.call !== 'IDLE';
      if (wasUp && !call.up) session.callEnded();
    },
  });
  try {
    device.start();
    device.sipRinging();
    device.sipEstablished();
    // the access token ran out and the Hub closed the connection; the forced refresh is refused
    clock.now += 600_000;
    sockets[0]?.onclose?.({ code: 4401 });
    await settled();
    for (let round = 1; round <= 3; round += 1) {
      retries.pop()?.();
      sockets.at(-1)?.onopen?.({});
      await settled();
    }
    assert.ok(sockets.length > 1, 'the device keeps trying to reach the Hub');
    assert.equal(snapshot?.call, 'ACTIVE');
    assert.equal(snapshot?.connection, 'RECONNECTING');
    assert.equal(released, 0);
    assert.deepEqual(sessions, []);
    device.sipEnded();
    assert.deepEqual(sessions, [undefined]);
  } finally {
    await device.stop();
    issuer.close();
  }
});

test('#1187 a refused token past the access token life keeps the call too', async () => {
  const { issuer, sessions, clock, session } = await refusedSession({ up: true });
  try {
    clock.now += 600_000;
    await assert.rejects(
      session.accessToken(),
      (error) => (error as SessionError).code === 'UNAVAILABLE',
    );
    assert.deepEqual(sessions, []);
  } finally {
    issuer.close();
  }
});

test('#1187 without a call a refused refresh token signs out at once', async () => {
  const { issuer, sessions, told, session } = await refusedSession({ up: false });
  try {
    assert.equal(await session.accessToken({ force: true }), undefined);
    assert.deepEqual(sessions, [undefined]);
    assert.equal(told.lost, 0);
  } finally {
    issuer.close();
  }
});

test('#1187 a call that ends with a working session changes nothing', async () => {
  const { issuer, store, sessions, session } = await refusedSession({ up: false });
  try {
    session.callEnded();
    assert.deepEqual(sessions, []);
    assert.equal(store.value, 'refresh-1');
  } finally {
    issuer.close();
  }
});

test('#1187 signing out during a call with a lost session ends it at once', async () => {
  const { issuer, sessions, session } = await refusedSession({ up: true });
  try {
    await session.accessToken({ force: true });
    await session.logout();
    assert.deepEqual(sessions, [undefined]);
    session.callEnded();
    assert.deepEqual(sessions, [undefined]);
  } finally {
    issuer.close();
  }
});

test('#1187 a disabled account ends at once, also during a call', async () => {
  const { issuer, sessions, told, session } = await refusedSession({ up: true });
  issuer.state.refusal = { error_description: 'User disabled' };
  try {
    assert.equal(await session.accessToken({ force: true }), undefined);
    assert.deepEqual(sessions, [undefined]);
    assert.equal(told.lost, 0);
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
