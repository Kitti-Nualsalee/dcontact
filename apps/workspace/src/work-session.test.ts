import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canMoveFrom,
  createWorkSessionApi,
  LEASE_REQUIRED_CLOSE_CODE,
  WorkSessionClient,
  WorkSessionRequestError,
  type WorkSessionApi,
  type WorkSessionHolder,
  type WorkSessionLease,
  type WorkSessionStatus,
  type WorkSessionSurface,
  type WorkSessionTimers,
} from './work-session.js';

/** fake clock + timer — time advances by hand with `advance` */
function fakeClock(start = Date.parse('2026-09-28T09:00:00.000Z')) {
  let now = start;
  let nextId = 1;
  const tasks = new Map<number, { at: number; every?: number; run: () => void }>();
  const timers: WorkSessionTimers = {
    setInterval: (run, ms) => {
      const id = nextId++;
      tasks.set(id, { at: now + ms, every: ms, run });
      return id;
    },
    clearInterval: (id) => void tasks.delete(id as number),
    setTimeout: (run, ms) => {
      const id = nextId++;
      tasks.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout: (id) => void tasks.delete(id as number),
  };
  return {
    timers,
    now: () => now,
    pending: () => tasks.size,
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, task]) => task.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, task] = due;
        now = task.at;
        if (task.every) task.at += task.every;
        else tasks.delete(id);
        task.run();
        await flush();
      }
      now = until;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function leaseOf(id: string, at: number, surface: WorkSessionSurface = 'workspace') {
  return {
    leaseId: id,
    surface,
    hostOrigin: null,
    acquiredAt: new Date(at).toISOString(),
    expiresAt: new Date(at + 60_000).toISOString(),
    ttlSeconds: 60,
    heartbeatSeconds: 20,
  } satisfies WorkSessionLease;
}

const holderA: WorkSessionHolder = {
  leaseId: 'lease-a',
  surface: 'workspace',
  hostOrigin: null,
  acquiredAt: '2026-09-28T08:55:00.000Z',
  busy: false,
};

/** fake API: records every request and answers as the test sets it up */
interface FakeApi {
  status: WorkSessionStatus;
  acquireResult?: WorkSessionLease | WorkSessionRequestError;
  takeoverResult?: WorkSessionLease | WorkSessionRequestError;
  calls: string[];
  impl: WorkSessionApi;
}

function fakeApi(clock: ReturnType<typeof fakeClock>): FakeApi {
  const calls: string[] = [];
  const api: FakeApi = {
    status: { holder: null },
    calls,
    impl: {
      status: async () => {
        calls.push('status');
        return api.status;
      },
      acquire: async (surface) => {
        calls.push(`acquire:${surface}`);
        const result = api.acquireResult ?? leaseOf('lease-new', clock.now());
        if (result instanceof Error) throw result;
        return result;
      },
      takeover: async (surface, expected) => {
        calls.push(`takeover:${surface}:${expected}`);
        const result = api.takeoverResult ?? leaseOf('lease-moved', clock.now(), surface);
        if (result instanceof Error) throw result;
        return result;
      },
      release: async (leaseId) => {
        calls.push(`release:${leaseId}`);
      },
    },
  };
  return api;
}

function setup(options: { busy?: () => boolean; surface?: 'workspace' | 'dphone' } = {}) {
  const clock = fakeClock();
  const api = fakeApi(clock);
  const client = new WorkSessionClient({
    surface: options.surface ?? 'workspace',
    api: api.impl,
    busy: options.busy,
    now: clock.now,
    timers: clock.timers,
  });
  const phases: string[] = [];
  client.subscribe((state) => phases.push(state.phase));
  return { clock, api, client, phases };
}

test('#583: lease enforced for every tenant — an unreadable state (e.g. 403/404) = error then retry, never skipping to work without a lease', async () => {
  const { api, client } = setup();
  api.impl.status = async () => {
    api.calls.push('status');
    throw new WorkSessionRequestError(404);
  };
  await client.start({ autoAcquire: true });
  assert.equal(client.current().phase, 'error');
  assert.equal(client.ownsWork(), false);
  assert.equal(client.leaseId(), undefined);
  assert.deepEqual(api.calls, ['status']);
});

test('acquire → heartbeat every 20 seconds over WS → lease.revoked (takeover) stops taking work immediately and shows the new holder', async () => {
  const { api, client, clock, phases } = setup();
  await client.start({ autoAcquire: true });
  assert.equal(client.current().phase, 'held');
  assert.equal(client.leaseId(), 'lease-new');
  assert.deepEqual(api.calls, ['status', 'acquire:workspace']);

  const sent: unknown[] = [];
  client.attachSocket({ send: (message) => sent.push(message) });
  await clock.advance(19_999);
  assert.equal(sent.length, 0);
  await clock.advance(1);
  assert.deepEqual(sent, [{ type: 'lease:heartbeat', leaseId: 'lease-new' }]);
  // the server renews → passing the old TTL is not treated as expiry
  client.handleSocketEvent({
    type: 'lease.active',
    leaseId: 'lease-new',
    expiresAt: new Date(clock.now() + 60_000).toISOString(),
  });
  await clock.advance(40_000);
  assert.equal(client.current().phase, 'held');
  assert.equal(sent.length, 3);

  // someone else's/old lease has no effect
  assert.equal(
    client.handleSocketEvent({ type: 'lease.revoked', leaseId: 'other', reason: 'takeover' }),
    true,
  );
  assert.equal(client.current().phase, 'held');

  api.status = { holder: { ...holderA, leaseId: 'lease-b', surface: 'dphone' } };
  client.handleSocketEvent({ type: 'lease.revoked', leaseId: 'lease-new', reason: 'takeover' });
  assert.equal(
    client.ownsWork(),
    false,
    'stops taking work immediately, before the server answers',
  );
  await flush();
  assert.deepEqual(client.current(), {
    phase: 'standby',
    holder: { ...holderA, leaseId: 'lease-b', surface: 'dphone' },
    loss: 'takeover',
  });
  // no more heartbeat after losing the lease
  await clock.advance(20_000);
  assert.equal(sent.length, 3);
  assert.deepEqual(phases.slice(0, 3), ['checking', 'acquiring', 'held']);
});

test('lease.expired and WS close 4409 = expired; WS dropped past the TTL and the grace while idle counts as self-expired, but not while there is work', async () => {
  let busy = false;
  const expired = setup({ busy: () => busy });
  await expired.client.start({ autoAcquire: true });
  expired.client.handleSocketEvent({ type: 'lease.expired', leaseId: 'lease-new' });
  await flush();
  assert.deepEqual(expired.client.current(), { phase: 'standby', holder: null, loss: 'expired' });

  const rejected = setup();
  await rejected.client.start({ autoAcquire: true });
  rejected.client.handleSocketClosed(LEASE_REQUIRED_CLOSE_CODE);
  await flush();
  assert.equal(rejected.client.current().phase, 'standby');
  // WS closed for another reason (e.g. network) is not a lost lease
  const network = setup();
  await network.client.start({ autoAcquire: true });
  network.client.handleSocketClosed(1006);
  assert.equal(network.client.current().phase, 'held');

  // a call in progress: even if the WS drops past the TTL it still holds the lease (the server does not release while there is work — ADR-026 item 4)
  const silent = setup({ busy: () => busy });
  await silent.client.start({ autoAcquire: true });
  busy = true;
  await silent.clock.advance(180_000);
  assert.equal(silent.client.current().phase, 'held');
  busy = false;
  await silent.clock.advance(20_000);
  assert.deepEqual(silent.client.current(), { phase: 'standby', holder: null, loss: 'expired' });
});

test('has a holder → standby with the holder; a non-leader tab does not request a lease itself; release the lease on page close', async () => {
  const held = setup();
  held.api.acquireResult = new WorkSessionRequestError(409, 'WORK_SESSION_HELD', holderA);
  await held.client.start({ autoAcquire: true });
  assert.deepEqual(held.client.current(), { phase: 'standby', holder: holderA });

  const follower = setup();
  await follower.client.start({ autoAcquire: false });
  assert.deepEqual(follower.client.current(), { phase: 'standby', holder: null });
  assert.deepEqual(follower.api.calls, ['status']);
  // became the origin leader and no holder → request itself
  follower.client.setAutoAcquire(true);
  await flush();
  assert.equal(follower.client.current().phase, 'held');

  follower.client.releaseOnExit();
  await flush();
  assert.deepEqual(follower.api.calls.at(-1), 'release:lease-new');
  assert.equal(follower.clock.pending(), 0);
});

test('takeover: after confirming, move with expectedLeaseId → hold the new lease; a holder with work = no request sent', async () => {
  const { api, client } = setup({ surface: 'dphone' });
  api.status = { holder: { ...holderA, busy: true } };
  await client.start({ autoAcquire: true });
  assert.deepEqual(api.calls, ['status'], 'has a holder → do not fire acquire');
  await client.takeover();
  assert.deepEqual(api.calls, ['status'], 'holder has work → do not send takeover');
  assert.deepEqual(client.current(), {
    phase: 'standby',
    holder: { ...holderA, busy: true },
    rejection: 'busy',
  });

  api.status = { holder: holderA };
  await client.refresh();
  assert.deepEqual(client.current(), { phase: 'standby', holder: holderA });
  await client.takeover();
  assert.deepEqual(api.calls.at(-1), 'takeover:dphone:lease-a');
  assert.equal(client.current().phase, 'held');
  assert.equal(client.leaseId(), 'lease-moved');
});

test('#1340 takeover: a lapsed holder with only wrap-ups left is moved from after confirming; an active one is not', async () => {
  const { api, client } = setup({ surface: 'dphone' });
  const lapsed = { ...holderA, busy: true, lapsed: true, takeoverable: true, wrapupCount: 2 };
  api.status = { holder: lapsed };
  await client.start({ autoAcquire: false });
  await client.takeover();
  assert.deepEqual(api.calls.at(-1), 'takeover:dphone:lease-a');
  assert.equal(client.leaseId(), 'lease-moved');

  const active = setup({ surface: 'dphone' });
  active.api.status = { holder: { ...holderA, busy: true, lapsed: true, wrapupCount: 1 } };
  await active.client.start({ autoAcquire: false });
  await active.client.takeover();
  assert.deepEqual(active.api.calls, ['status'], 'active work: no takeover request');
});

test('takeover rejected (BUSY/CHANGED/network) → back to standby with the reason, not holding the lease, and retryable', async () => {
  const { api, client, clock } = setup();
  api.status = { holder: holderA };
  await client.start({ autoAcquire: true });

  api.takeoverResult = new WorkSessionRequestError(409, 'WORK_SESSION_BUSY', {
    ...holderA,
    busy: true,
  });
  await client.takeover();
  assert.deepEqual(client.current(), {
    phase: 'standby',
    holder: { ...holderA, busy: true },
    rejection: 'busy',
  });
  assert.equal(client.ownsWork(), false);

  // automatic check round: the holder finished work → the move button enables itself
  await clock.advance(20_000);
  assert.deepEqual(client.current(), { phase: 'standby', holder: holderA });

  const holderB = { ...holderA, leaseId: 'lease-b' };
  api.takeoverResult = new WorkSessionRequestError(409, 'WORK_SESSION_CHANGED');
  api.status = { holder: holderB };
  await client.takeover();
  assert.deepEqual(client.current(), { phase: 'standby', holder: holderB, rejection: 'changed' });

  api.takeoverResult = new WorkSessionRequestError(503);
  await client.takeover();
  assert.deepEqual(client.current(), { phase: 'standby', holder: holderB, rejection: 'failed' });

  api.takeoverResult = undefined;
  await client.takeover();
  assert.equal(client.current().phase, 'held');
  assert.deepEqual(
    api.calls.filter((call) => call.startsWith('takeover')),
    [
      'takeover:workspace:lease-a',
      'takeover:workspace:lease-a',
      'takeover:workspace:lease-b',
      'takeover:workspace:lease-b',
    ],
  );
});

test('failing to talk to the server → error then automatic retry; an answer arriving after stop is dropped', async () => {
  const { api, client, clock } = setup();
  let fail = true;
  const status = api.impl.status;
  api.impl.status = async () => {
    if (fail) throw new WorkSessionRequestError(503);
    return status();
  };
  await client.start({ autoAcquire: true });
  assert.equal(client.current().phase, 'error');
  fail = false;
  await clock.advance(20_000);
  assert.equal(client.current().phase, 'held');

  const late = setup();
  let resolve!: (value: WorkSessionStatus) => void;
  late.api.impl.status = () => new Promise((done) => (resolve = done));
  const started = late.client.start({ autoAcquire: true });
  late.client.stop();
  resolve({ holder: null });
  await started;
  assert.equal(late.client.current().phase, 'checking');
  assert.deepEqual(late.api.calls, []);
});

test('HTTP: sends bearer + surface, reads the 409 envelope with the holder, 404 = not enforced, releases with a header', async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const replies: Response[] = [];
  const api = createWorkSessionApi({
    baseUrl: 'https://api.example/',
    accessToken: () => 'token-in-memory',
    fetch: async (input, init) => {
      requests.push({ url: String(input), init });
      return replies.shift()!;
    },
  });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  replies.push(json(200, { holder: holderA }));
  assert.deepEqual(await api.status(), { holder: holderA });
  assert.equal(requests[0]?.url, 'https://api.example/api/v1/me/work-session');
  assert.equal(
    (requests[0]?.init?.headers as Record<string, string>).authorization,
    'Bearer token-in-memory',
  );

  // #583: there is no "not enforced" mode — 404/403 are failures, and a body without a holder = no holder
  replies.push(new Response('not found', { status: 404 }));
  await assert.rejects(api.status(), WorkSessionRequestError);
  replies.push(new Response('<html></html>', { status: 200 }));
  assert.deepEqual(await api.status(), { holder: null });
  replies.push(new Response('down', { status: 503 }));
  await assert.rejects(api.status(), WorkSessionRequestError);

  replies.push(json(409, { code: 'WORK_SESSION_HELD', holder: holderA }));
  await assert.rejects(api.acquire('workspace'), (error: WorkSessionRequestError) => {
    assert.equal(error.code, 'WORK_SESSION_HELD');
    assert.deepEqual(error.holder, holderA);
    return true;
  });
  assert.deepEqual(JSON.parse(String(requests.at(-1)?.init?.body)), { surface: 'workspace' });

  replies.push(json(201, leaseOf('lease-x', Date.parse('2026-09-28T09:00:00.000Z'))));
  assert.equal((await api.takeover('workspace', 'lease-a')).leaseId, 'lease-x');
  assert.equal(requests.at(-1)?.url, 'https://api.example/api/v1/me/work-session/takeover');
  assert.deepEqual(JSON.parse(String(requests.at(-1)?.init?.body)), {
    surface: 'workspace',
    expectedLeaseId: 'lease-a',
  });

  replies.push(new Response(null, { status: 204 }));
  await api.release('lease-x', { keepalive: true });
  assert.equal(requests.at(-1)?.init?.method, 'DELETE');
  assert.equal(
    (requests.at(-1)?.init?.headers as Record<string, string>)['x-work-session-lease-id'],
    'lease-x',
  );
  assert.equal(requests.at(-1)?.init?.keepalive, true);
});

test('D-Phone disconnect releases an idle work session and preserves busy work', async () => {
  let busy = true;
  const { api, client } = setup({ busy: () => busy });
  await client.start({ autoAcquire: true });
  await client.releaseIdle();
  assert.equal(client.leaseId(), 'lease-new');
  assert.equal(api.calls.includes('release:lease-new'), false);

  busy = false;
  await client.releaseIdle();
  assert.equal(client.leaseId(), undefined);
  assert.equal(client.current().phase, 'standby');
  assert.equal(api.calls.filter((call) => call === 'release:lease-new').length, 1);
  await client.acquire();
  assert.equal(client.leaseId(), 'lease-new');
  client.stop();
});

test('#1340 a release that fails keeps the lease beating, and a later one gives it back', async () => {
  for (const code of [undefined, 'WORK_SESSION_BUSY']) {
    const { api, client, clock } = setup();
    const release = api.impl.release;
    api.impl.release = async () => {
      throw new WorkSessionRequestError(code ? 409 : 503, code);
    };
    await client.start({ autoAcquire: true });
    const sent: string[] = [];
    client.attachSocket({ send: (message) => void sent.push(message.leaseId) });
    assert.equal(await client.releaseIdle(), false);
    assert.equal(client.leaseId(), 'lease-new');
    await clock.advance(20_000);
    assert.deepEqual(sent, ['lease-new']);
    api.impl.release = release;
    assert.equal(await client.releaseIdle(), true);
    assert.equal(client.leaseId(), undefined);
    client.stop();
  }
});

test('#1340 C1: an embed that reloaded sends its remembered lease with acquire; other surfaces never do', async () => {
  const bodies: unknown[] = [];
  const api = createWorkSessionApi({
    baseUrl: 'https://api.example',
    accessToken: () => 'token',
    hostOrigin: 'https://crm.example.test',
    resumeLeaseId: () => 'lease-before-reload',
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          leaseId: 'lease-before-reload',
          surface: 'embedded',
          acquiredAt: '2026-12-18T09:00:00.000Z',
          expiresAt: '2026-12-18T09:01:00.000Z',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await api.acquire('embedded');
  await api.acquire('workspace');
  assert.deepEqual(bodies, [
    {
      surface: 'embedded',
      hostOrigin: 'https://crm.example.test',
      resumeLeaseId: 'lease-before-reload',
    },
    { surface: 'workspace' },
  ]);
});

test('#1340 a takeover carries the Hub device of D-Phone and an embed, never of Workspace', async () => {
  const bodies: Record<string, unknown>[] = [];
  const api = createWorkSessionApi({
    baseUrl: 'https://api.example',
    accessToken: () => 'token',
    hostOrigin: 'https://crm.example.test',
    voiceDeviceId: () => 'device-1',
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          leaseId: 'l',
          surface: 'dphone',
          acquiredAt: '2026-12-18T09:00:00.000Z',
          expiresAt: '2026-12-18T09:01:00.000Z',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await api.takeover('dphone', 'old');
  await api.takeover('embedded', 'old');
  await api.takeover('workspace', 'old');
  assert.deepEqual(
    bodies.map((body) => body.voiceDeviceId),
    ['device-1', 'device-1', undefined],
  );
});

test('#1340 C1: a reloaded embed whose own busy lease is the holder acquires again; any other holder stays standby', async () => {
  const own = { ...holderA, leaseId: 'lease-before', surface: 'embedded' as const, busy: true };
  for (const [holder, expected] of [
    [own, ['status', 'acquire:embedded']],
    [{ ...own, leaseId: 'lease-other' }, ['status']],
    [{ ...own, surface: 'workspace' as const }, ['status']],
  ] as const) {
    const clock = fakeClock();
    const api = fakeApi(clock);
    api.status = { holder };
    api.impl.resumableLeaseId = () => 'lease-before';
    const client = new WorkSessionClient({
      surface: 'embedded',
      api: api.impl,
      now: clock.now,
      timers: clock.timers,
    });
    await client.start({ autoAcquire: true });
    assert.deepEqual(api.calls, expected);
  }
});

test('#1340 C1: a tab that becomes the leader later also takes back its own lease', async () => {
  const clock = fakeClock();
  const api = fakeApi(clock);
  api.status = {
    holder: { ...holderA, leaseId: 'lease-before', surface: 'embedded', busy: false },
  };
  api.impl.resumableLeaseId = () => 'lease-before';
  const client = new WorkSessionClient({
    surface: 'embedded',
    api: api.impl,
    now: clock.now,
    timers: clock.timers,
  });
  await client.start({ autoAcquire: false });
  assert.deepEqual(api.calls, ['status']);
  client.setAutoAcquire(true);
  await Promise.resolve();
  assert.deepEqual(api.calls, ['status', 'acquire:embedded']);
});

test('#1340 an embed that lost its lease while its call kept it takes the same lease back at once, and a manual check does too', async () => {
  const own = {
    ...holderA,
    leaseId: 'lease-before',
    surface: 'embedded' as const,
    busy: true,
    lapsed: true,
  };
  const clock = fakeClock();
  const api = fakeApi(clock);
  api.impl.resumableLeaseId = () => 'lease-before';
  const client = new WorkSessionClient({
    surface: 'embedded',
    api: api.impl,
    busy: () => true,
    now: clock.now,
    timers: clock.timers,
  });
  await client.start({ autoAcquire: true });
  assert.equal(client.current().phase, 'held');
  api.status = { holder: own };
  client.handleSocketEvent({ type: 'lease.expired', leaseId: 'lease-new' });
  await flush();
  assert.deepEqual(api.calls.slice(-3), ['acquire:embedded', 'status', 'acquire:embedded']);
  assert.equal(client.current().phase, 'held');
  // someone else's lease is only shown, never taken
  const other = fakeApi(clock);
  other.status = { holder: { ...own, leaseId: 'lease-other' } };
  other.impl.resumableLeaseId = () => 'lease-before';
  const bystander = new WorkSessionClient({
    surface: 'embedded',
    api: other.impl,
    now: clock.now,
    timers: clock.timers,
  });
  await bystander.start({ autoAcquire: false });
  await bystander.refresh();
  assert.equal(other.calls.includes('acquire:embedded'), false);
  assert.equal(bystander.current().phase, 'standby');
});

test('#1340 an own lease the server refused to hand back is not asked for again until the holder changes, and the loss is kept', async () => {
  const own = { ...holderA, leaseId: 'lease-before', surface: 'embedded' as const, busy: true };
  const clock = fakeClock();
  const api = fakeApi(clock);
  api.impl.resumableLeaseId = () => 'lease-before';
  const client = new WorkSessionClient({
    surface: 'embedded',
    api: api.impl,
    busy: () => true,
    now: clock.now,
    timers: clock.timers,
  });
  await client.start({ autoAcquire: true });
  api.status = { holder: own };
  api.acquireResult = new WorkSessionRequestError(409, 'WORK_SESSION_HELD', own);
  client.handleSocketEvent({ type: 'lease.expired', leaseId: 'lease-new' });
  await flush();
  const state = client.current();
  assert.equal(state.phase, 'standby');
  assert.equal(state.phase === 'standby' ? state.loss : undefined, 'expired');
  const asked = api.calls.filter((call) => call === 'acquire:embedded').length;
  await client.refresh();
  await client.refresh();
  assert.equal(api.calls.filter((call) => call === 'acquire:embedded').length, asked);
});

test('#1340 canMoveFrom: free of work, or lapsed with only wrap-ups left', () => {
  assert.equal(canMoveFrom(holderA), true);
  assert.equal(canMoveFrom({ ...holderA, busy: true }), false);
  assert.equal(canMoveFrom({ ...holderA, busy: true, lapsed: true }), false);
  assert.equal(canMoveFrom({ ...holderA, busy: true, lapsed: true, takeoverable: true }), true);
});

test('an API that is away for longer than the TTL: the idle lease waits a minute more and the server decides', async () => {
  const { clock, client } = setup();
  await client.start({ autoAcquire: true });
  client.handleSocketClosed(1006);
  await clock.advance(100_000);
  assert.equal(client.current().phase, 'held');
  // back in time: the server still has the lease
  const sent: unknown[] = [];
  client.attachSocket({ send: (message) => void sent.push(message) });
  client.handleSocketEvent({
    type: 'lease.active',
    leaseId: 'lease-new',
    expiresAt: new Date(clock.now() + 60_000).toISOString(),
  });
  await clock.advance(20_000);
  assert.deepEqual(sent, [{ type: 'lease:heartbeat', leaseId: 'lease-new' }]);
  // away again, and not back in time
  client.handleSocketClosed(1006);
  await clock.advance(100_000);
  assert.deepEqual(client.current(), { phase: 'standby', holder: null, loss: 'expired' });
});
