import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { FakeKeycloak } from './fake-keycloak.js';
import { ExtensionSession, type MemoryArea, type SessionUser } from './session.js';

const REDIRECT = 'https://extension.chromiumapp.org/';

function memory(): MemoryArea & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    get: async (key) =>
      Object.fromEntries([...items].filter(([name]) => key === null || name === key)),
    set: async (values) => {
      for (const [key, value] of Object.entries(values)) items.set(key, value);
    },
    remove: async (key) => void items.delete(key),
    clear: async () => items.clear(),
  };
}

async function keycloak(t: TestContext) {
  const server = await FakeKeycloak.start();
  t.after(() => server.stop());
  const { state } = server;
  /** what the window of Chrome does */
  const flow = async (address: string, interactive: boolean) => {
    if (!state.sso && interactive) state.sso = 'somchai';
    const answer = await fetch(address, { redirect: 'manual' });
    return answer.headers.get('location') ?? undefined;
  };
  return { state, flow, issuer: server.issuer, endSession: () => server.endSession() };
}

async function phone(t: TestContext) {
  const server = await keycloak(t);
  const seen = { users: [] as (string | undefined)[], tokens: [] as string[], busy: false };
  const storage = memory();
  const open = () =>
    new ExtensionSession({
      issuer: server.issuer,
      clientId: 'dphone-extension',
      redirectUri: REDIRECT,
      flow: server.flow,
      storage,
      busy: () => seen.busy,
      onUser: (user: SessionUser | undefined) => seen.users.push(user?.id),
      onAccessToken: (token) => seen.tokens.push(token),
    });
  const sessions: ExtensionSession[] = [];
  t.after(async () => {
    for (const session of sessions) await session.signOut();
  });
  return {
    ...server,
    seen,
    storage,
    open: () => {
      const session = open();
      sessions.push(session);
      return session;
    },
  };
}

test('asks nobody when the browser is signed in, and waits for the user when it is not', async (t) => {
  const { open, state, seen } = await phone(t);
  const session = open();
  assert.equal(await session.restore(), undefined);
  assert.deepEqual(state.prompts, ['none']);
  assert.equal(await session.accessToken(), undefined);
  await session.signIn();
  assert.deepEqual(seen.users, ['somchai']);
  assert.equal(await session.accessToken(), 'access-1');

  // another page of the same browser run
  const reloaded = open();
  assert.deepEqual(await reloaded.restore(), { id: 'somchai', name: 'Name somchai' });
  assert.equal(await reloaded.accessToken(), 'access-1');
  assert.equal(state.prompts.length, 2);
});

test('two callers share one refresh, so a one-time refresh token is never used twice', async (t) => {
  const { open, state, seen } = await phone(t);
  const session = open();
  await session.signIn();
  const both = await Promise.all([
    session.accessToken({ force: true }),
    session.accessToken({ force: true }),
  ]);
  assert.deepEqual(both, ['access-2', 'access-2']);
  assert.equal(state.refreshes, 1);
  assert.deepEqual(seen.tokens, ['access-1', 'access-2']);
});

test('Keycloak in trouble keeps the token that still works and the sign-in', async (t) => {
  const { open, state, seen } = await phone(t);
  const session = open();
  await session.signIn();
  state.refuse = { status: 503, error: 'temporarily_unavailable' };
  assert.equal(await session.accessToken({ force: true }), 'access-1');
  assert.deepEqual(seen.users, ['somchai']);
});

test('a session that ended comes back from the SSO session of the same user', async (t) => {
  const { open, endSession, seen } = await phone(t);
  const session = open();
  await session.signIn();
  endSession();
  assert.equal(await session.accessToken({ force: true }), 'access-2');
  assert.deepEqual(seen.users, ['somchai']);
});

test('an ended session signs out, but not during a call', async (t) => {
  const { open, endSession, state, seen } = await phone(t);
  const session = open();
  await session.signIn();
  endSession();
  state.sso = undefined;
  seen.busy = true;
  assert.equal(await session.accessToken({ force: true }), 'access-1');
  assert.deepEqual(seen.users, ['somchai']);
  seen.busy = false;
  assert.equal(await session.accessToken({ force: true }), undefined);
  assert.deepEqual(seen.users, ['somchai', undefined]);
});

test('another user in the browser never takes over the running phone', async (t) => {
  const { open, endSession, state, seen } = await phone(t);
  const session = open();
  await session.signIn();
  endSession();
  state.sso = 'suda';
  assert.equal(await session.accessToken({ force: true }), undefined);
  assert.deepEqual(seen.users, ['somchai', undefined]);
  assert.equal(await session.accessToken(), undefined);
});

test('signing out revokes the refresh token and a reload does not sign in again', async (t) => {
  const { open, state, storage, seen } = await phone(t);
  const session = open();
  await session.signIn();
  await session.signOut();
  assert.deepEqual(state.revoked, ['refresh-1']);
  assert.deepEqual(seen.users, ['somchai', undefined]);
  assert.equal([...storage.items.values()].join().includes('refresh-1'), false);
  assert.equal(await open().restore(), undefined);
  assert.equal(state.prompts.length, 1);
});
