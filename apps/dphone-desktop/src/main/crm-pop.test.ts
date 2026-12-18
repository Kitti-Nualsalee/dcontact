import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CrmOpenedCalls, openableCrmUrl, openCrmPage } from './crm-pop';

const CALL = '5f0f3a1e-2b55-4c1e-9d2a-0b1c2d3e4f50';
const ORIGIN = 'https://crm.example.com';

function setup(answer: () => Response | Promise<Response>) {
  const state = { requests: [] as { url: string; init?: RequestInit }[], opened: [] as string[] };
  const deps = {
    apiUrl: 'https://api.example.com',
    accessToken: 'tok',
    opened: new CrmOpenedCalls(),
    openExternal: async (url: string) => {
      state.opened.push(url);
    },
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      state.requests.push({ url: String(url), init });
      return answer();
    }) as typeof fetch,
  };
  return { state, deps };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test('#1340: only an https URL on the origin the server named is opened', () => {
  assert.equal(openableCrmUrl(`${ORIGIN}/c?p=1`, ORIGIN), `${ORIGIN}/c?p=1`);
  assert.equal(openableCrmUrl('http://crm.example.com/c', 'http://crm.example.com'), undefined);
  assert.equal(openableCrmUrl('https://evil.example.com/c', ORIGIN), undefined);
  assert.equal(openableCrmUrl('https://crm.example.com.evil.test/c', ORIGIN), undefined);
  assert.equal(openableCrmUrl('https://u:p@crm.example.com/c', ORIGIN), undefined);
  assert.equal(openableCrmUrl('javascript:alert(1)', ORIGIN), undefined);
  assert.equal(openableCrmUrl(`${ORIGIN}/c`, `${ORIGIN}/`), undefined);
  assert.equal(openableCrmUrl(undefined, ORIGIN), undefined);
});

test('#1340: the page opens once per call, and the server is asked with the Agent token', async () => {
  const { state, deps } = setup(() =>
    json({ status: 'open', url: `${ORIGIN}/c?p=1`, origin: ORIGIN }),
  );
  assert.equal(await openCrmPage(deps, { interactionId: CALL, moment: 'ANSWERED' }), 'OPENED');
  assert.deepEqual(state.opened, [`${ORIGIN}/c?p=1`]);
  const sent = state.requests[0]!;
  assert.equal(sent.url, 'https://api.example.com/api/v1/workspace/agent/crm-screen-pop');
  assert.equal((sent.init?.headers as Record<string, string>).authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(String(sent.init?.body)), {
    interactionId: CALL,
    moment: 'ANSWERED',
  });
  // a re-read, a reconnect or the other moment asks nothing and opens nothing
  assert.equal(
    await openCrmPage(deps, { interactionId: CALL, moment: 'RINGING' }),
    'ALREADY_OPENED',
  );
  assert.equal(state.requests.length, 1);
  assert.equal(state.opened.length, 1);
});

test('#1340: what the server leaves out is not opened and is reported', async () => {
  for (const [status, result] of [
    ['off', 'OFF'],
    ['later', 'LATER'],
    ['embedded', 'EMBEDDED'],
    ['no_identifier', 'NO_IDENTIFIER'],
  ] as const) {
    const { state, deps } = setup(() => json({ status }));
    assert.equal(await openCrmPage(deps, { interactionId: CALL, moment: 'RINGING' }), result);
    assert.equal(state.opened.length, 0);
    // not opened = not remembered: the other moment may still open it
    assert.equal(deps.opened.has(CALL), false);
  }
});

test('#1340: a bad answer, a foreign origin or a browser that refuses opens nothing', async () => {
  const request = { interactionId: CALL, moment: 'ANSWERED' };
  for (const answer of [
    () => json({}, 500),
    () => new Response('not json', { status: 200 }),
    () => json({ status: 'open', url: 'https://evil.example.com/c', origin: ORIGIN }),
    () =>
      json({ status: 'open', url: 'http://crm.example.com/c', origin: 'http://crm.example.com' }),
    () => json({ status: 'maybe' }),
  ]) {
    const { state, deps } = setup(answer);
    assert.equal(await openCrmPage(deps, request), 'FAILED');
    assert.equal(state.opened.length, 0);
  }
  const refusing = setup(() => json({ status: 'open', url: `${ORIGIN}/c`, origin: ORIGIN }));
  refusing.deps.openExternal = async () => {
    throw new Error('no browser');
  };
  assert.equal(await openCrmPage(refusing.deps, request), 'FAILED');
  assert.equal(refusing.deps.opened.has(CALL), false);
});

test('#1340: a request that is not a call id and a moment never reaches the server', async () => {
  const { state, deps } = setup(() => json({ status: 'off' }));
  assert.equal(await openCrmPage(deps, { interactionId: '../x', moment: 'ANSWERED' }), 'FAILED');
  assert.equal(await openCrmPage(deps, { interactionId: CALL, moment: 'NOW' }), 'FAILED');
  assert.equal(state.requests.length, 0);
});

test('#1340: the list of opened calls forgets the oldest, not the newest', () => {
  const opened = new CrmOpenedCalls();
  for (let index = 0; index < 205; index += 1) opened.add(`call-${index}`);
  assert.equal(opened.has('call-0'), false);
  assert.equal(opened.has('call-204'), true);
});

test('#1340: a server without the route, a call that is not ours and an ended call say nothing to the Agent', async () => {
  for (const answer of [
    () => json({}, 404),
    () => json({}, 403),
    () => json({ status: 'ended' }),
  ]) {
    const { state, deps } = setup(answer);
    assert.equal(await openCrmPage(deps, { interactionId: CALL, moment: 'ANSWERED' }), 'OFF');
    assert.equal(state.opened.length, 0);
    assert.equal(deps.opened.has(CALL), false);
  }
});

test('#1340: two asks for one call at once open the page once', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { state, deps } = setup(async () => {
    await gate;
    return json({ status: 'open', url: `${ORIGIN}/c`, origin: ORIGIN });
  });
  const first = openCrmPage(deps, { interactionId: CALL, moment: 'RINGING' });
  const second = await openCrmPage(deps, { interactionId: CALL, moment: 'ANSWERED' });
  assert.equal(second, 'ALREADY_OPENED');
  release();
  assert.equal(await first, 'OPENED');
  assert.equal(state.opened.length, 1);
});
