import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SocketLike } from '../../../packages/device-protocol/src/client';
import type { WorkSessionTimers } from '../../workspace/src/work-session';
import { agentNotFound, LeaseLink, sessionSocketUrl, type WorkSessionState } from './lease-link';

const LEASE = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const OTHER = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed: number | undefined;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number) {
    this.closed = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

class FakeTimers implements WorkSessionTimers {
  private next = 1;
  readonly intervals = new Map<number, () => void>();
  readonly timeouts = new Map<number, () => void>();
  setInterval(handler: () => void) {
    this.intervals.set(this.next, handler);
    return this.next++;
  }
  clearInterval(handle: unknown) {
    this.intervals.delete(handle as number);
  }
  setTimeout(handler: () => void) {
    this.timeouts.set(this.next, handler);
    return this.next++;
  }
  clearTimeout(handle: unknown) {
    this.timeouts.delete(handle as number);
  }
  tickIntervals() {
    for (const handler of [...this.intervals.values()]) handler();
  }
  runTimeouts() {
    const handlers = [...this.timeouts.values()];
    this.timeouts.clear();
    for (const handler of handlers) handler();
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(
  holder: object | null = null,
  accessToken: () => Promise<string | undefined> = async () => 'token-1',
) {
  const sockets: FakeSocket[] = [];
  const states: WorkSessionState[] = [];
  const events: unknown[] = [];
  const requests: { url: string; method: string; body?: unknown }[] = [];
  const timers = new FakeTimers();
  const lease = {
    leaseId: LEASE,
    surface: 'dphone',
    hostOrigin: null,
    acquiredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ttlSeconds: 60,
    heartbeatSeconds: 20,
  };
  const link = new LeaseLink({
    apiUrl: 'https://api.example.test',
    authorizedFetch: async (url, init) => {
      const method = init.method ?? 'GET';
      requests.push({ url, method, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (method === 'GET') return new Response(JSON.stringify({ holder }), { status: 200 });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(JSON.stringify(lease), { status: 201 });
    },
    accessToken,
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    randomId: () => 'tab-1',
    busy: () => false,
    onState: (state) => states.push(state),
    onEvent: (event) => events.push(event),
    timers,
  });
  return { link, sockets, states, events, requests, timers };
}

test('the socket address is the workspace session path on the API host', () => {
  assert.equal(
    sessionSocketUrl('https://api.example.test/base?x=1'),
    'wss://api.example.test/api/v1/workspace-session',
  );
  assert.equal(
    sessionSocketUrl('http://localhost:3100'),
    'ws://localhost:3100/api/v1/workspace-session',
  );
});

test('starting only reads the holder; taking work asks for a dphone lease and binds the socket', async () => {
  const { link, sockets, states, requests, timers } = setup();
  link.start();
  await flush();
  assert.equal(states.at(-1)?.phase, 'standby');
  assert.deepEqual(
    requests.map((r) => r.method),
    ['GET'],
  );
  assert.equal(sockets.length, 0);

  await link.acquire();
  assert.equal(link.leaseId(), LEASE);
  assert.deepEqual(requests[1], {
    url: 'https://api.example.test/api/v1/me/work-session',
    method: 'POST',
    body: { surface: 'dphone' },
  });
  assert.equal(sockets.length, 1);
  sockets[0]!.open();
  await flush();
  assert.deepEqual(sockets[0]!.sent[0], {
    type: 'auth:connect',
    accessToken: 'token-1',
    tabId: 'tab-1',
    leaseId: LEASE,
  });
  // no heartbeat before the server bound the socket
  timers.tickIntervals();
  assert.equal(sockets[0]!.sent.length, 1);
  sockets[0]!.receive({ type: 'workspace.session', session: {} });
  timers.tickIntervals();
  assert.deepEqual(sockets[0]!.sent.at(-1), { type: 'lease:heartbeat', leaseId: LEASE });
});

test('other socket events go to the caller; a takeover elsewhere stops work here', async () => {
  const { link, sockets, states, events } = setup();
  link.start();
  await flush();
  await link.acquire();
  sockets[0]!.open();
  await flush();
  sockets[0]!.receive({ type: 'voice_device.changed', tenantId: 't' });
  assert.deepEqual(events, [{ type: 'voice_device.changed', tenantId: 't' }]);
  sockets[0]!.receive({ type: 'lease.revoked', leaseId: LEASE, reason: 'takeover' });
  await flush();
  const lost = states.find((state) => state.phase === 'standby' && state.loss === 'takeover');
  assert.ok(lost, 'standby with loss takeover');
  assert.equal(sockets[0]!.closed, 1000);
  assert.equal(link.leaseId(), undefined);
});

test('a dropped socket reconnects while the lease is still held', async () => {
  const { link, sockets, timers } = setup();
  link.start();
  await flush();
  await link.acquire();
  sockets[0]!.open();
  await flush();
  sockets[0]!.drop(1006);
  assert.equal(sockets.length, 1);
  timers.runTimeouts();
  assert.equal(sockets.length, 2);
  sockets[1]!.open();
  await flush();
  assert.equal(sockets[1]!.sent[0]!.type, 'auth:connect');
});

test('#1187 a socket that cannot get a token closes and is tried again', async () => {
  let online = false;
  const { link, sockets, timers } = setup(null, async () => {
    if (!online) throw new Error('UNAVAILABLE');
    return 'token-1';
  });
  link.start();
  await flush();
  await link.acquire();
  sockets[0]!.open();
  await flush();
  assert.deepEqual(sockets[0]!.sent, []);
  assert.equal(sockets[0]!.closed, 1000);
  online = true;
  sockets[0]!.drop(1000);
  timers.runTimeouts();
  sockets[1]!.open();
  await flush();
  assert.equal(sockets[1]!.sent[0]!.type, 'auth:connect');
});

test('a refreshed token goes to the open socket', async () => {
  const { link, sockets } = setup();
  link.start();
  await flush();
  await link.acquire();
  sockets[0]!.open();
  await flush();
  link.tokenRefreshed('token-2');
  assert.deepEqual(sockets[0]!.sent.at(-1), {
    type: 'auth:refresh',
    accessToken: 'token-2',
    tabId: 'tab-1',
    leaseId: LEASE,
  });
});

test('moving work here needs the holder lease and releasing gives it back', async () => {
  const holder = {
    leaseId: OTHER,
    surface: 'workspace',
    hostOrigin: null,
    acquiredAt: new Date().toISOString(),
    busy: false,
  };
  const { link, requests, sockets } = setup(holder);
  link.start();
  await flush();
  await link.takeover();
  assert.deepEqual(requests[1], {
    url: 'https://api.example.test/api/v1/me/work-session/takeover',
    method: 'POST',
    body: { surface: 'dphone', expectedLeaseId: OTHER },
  });
  assert.equal(link.leaseId(), LEASE);
  assert.equal(await link.release(), true);
  // released, then the client reads the holder again for the standby screen
  assert.ok(requests.some((r) => r.method === 'DELETE'));
  assert.equal(link.leaseId(), undefined);
  assert.equal(sockets[0]!.closed, 1000);
  link.stop();
});

test('the server saying the lease changed stops work here', async () => {
  const { link, states } = setup();
  link.start();
  await flush();
  await link.acquire();
  link.lost();
  await flush();
  assert.ok(states.some((state) => state.phase === 'standby' && state.loss === 'expired'));
  assert.equal(link.leaseId(), undefined);
});

test('giving the lease back waits for a lease request still on its way', async () => {
  const { link, requests } = setup();
  link.start();
  await flush();
  const acquiring = link.acquire();
  const released = link.release();
  await acquiring;
  assert.equal(await released, true);
  assert.deepEqual(requests.map((r) => r.method).slice(1, 3), ['POST', 'DELETE']);
});

test('#1112: only a 404 AGENT_NOT_FOUND means the user has no Agent; the body stays readable', async () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const notFound = json(404, { code: 'AGENT_NOT_FOUND' });
  assert.equal(await agentNotFound(notFound), true);
  assert.deepEqual(await notFound.json(), { code: 'AGENT_NOT_FOUND' });
  assert.equal(await agentNotFound(json(404, { code: 'OTHER' })), false);
  assert.equal(await agentNotFound(json(500, { code: 'AGENT_NOT_FOUND' })), false);
  assert.equal(await agentNotFound(new Response('not json', { status: 404 })), false);
});
