import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiRequestAllowed, forwardApi, readCallWork, serverHasAgent } from './agent';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** answers per path; a path not listed is a 404 with no body, as for a route the server does not have */
const server =
  (routes: Record<string, () => Response>) =>
  async (url: string | URL | Request): Promise<Response> =>
    routes[new URL(String(url)).pathname]?.() ?? new Response('', { status: 404 });

const api = 'https://api.example.com';
const CAPABILITIES = '/api/v1/me/capabilities';
const WORK_SESSION = '/api/v1/me/work-session';

test('#1164: the capabilities answer decides when the server has it', async () => {
  const caps = (body: unknown, status = 200) =>
    server({ [CAPABILITIES]: () => json(status, body), [WORK_SESSION]: () => json(200, {}) });
  assert.equal(await serverHasAgent(api, 't', caps({ customerWork: false, phone: true })), false);
  assert.equal(await serverHasAgent(api, 't', caps({ customerWork: true, phone: false })), true);
  assert.equal(await serverHasAgent(api, 't', caps({ phone: true })), undefined);
  assert.equal(await serverHasAgent(api, 't', caps({}, 403)), undefined);
  assert.equal(await serverHasAgent(api, 't', caps({}, 503)), undefined);
});

test('#1112: an older server without capabilities: only 404 AGENT_NOT_FOUND says no Agent', async () => {
  const old = (status: number, body: unknown) =>
    server({ [WORK_SESSION]: () => json(status, body) });
  assert.equal(await serverHasAgent(api, 't', old(404, { code: 'AGENT_NOT_FOUND' })), false);
  assert.equal(await serverHasAgent(api, 't', old(200, { holder: null })), true);
  assert.equal(await serverHasAgent(api, 't', old(404, { code: 'OTHER' })), undefined);
  assert.equal(await serverHasAgent(api, 't', old(503, {})), undefined);
  assert.equal(
    await serverHasAgent(api, 't', async () => {
      throw new Error('offline');
    }),
    undefined,
  );
});

test('#1164: requests carry the bearer token, capabilities first', async () => {
  const seen: { path: string; auth: string | null }[] = [];
  await serverHasAgent('https://api.example.com/', 'abc', async (url, init) => {
    seen.push({
      path: new URL(String(url)).pathname,
      auth: new Headers(init?.headers).get('authorization'),
    });
    return new Response('', { status: 404 });
  });
  assert.deepEqual(seen, [
    { path: CAPABILITIES, auth: 'Bearer abc' },
    { path: WORK_SESSION, auth: 'Bearer abc' },
  ]);
});

const SNAPSHOT = '/api/v1/workspace/agent/snapshot';

test('#1248: the work of the incoming call comes with what the voice flow gathered', async () => {
  const interaction = {
    id: 'i-1',
    state: 'ASSIGNED',
    direction: 'INBOUND',
    caller: '0812345678',
    offerExpiresAt: '2026-12-16T03:00:20.000Z',
    flowData: [{ key: 'member', label: 'Member number', value: '1234567' }],
  };
  const read = (status: number, body: unknown) =>
    readCallWork(api, 't', server({ [SNAPSHOT]: () => json(status, body) }));
  assert.deepEqual(await read(200, { interaction }), {
    interactionId: 'i-1',
    offer: interaction.offerExpiresAt,
    flowData: interaction.flowData,
  });
  assert.equal(await read(200, { interaction: null }), null);
  assert.equal(await read(503, { interaction }), null);
  const offline = async () => {
    throw new Error('offline');
  };
  assert.equal(await readCallWork(api, 't', offline), null);
});

test('#1340: only the Agent API routes of the work session are forwarded, with the token added here', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response('{"ok":true}', { status: 200 });
  }) as typeof fetch;
  const ok = await forwardApi(
    api,
    'tok',
    {
      method: 'POST',
      path: '/api/v1/workspace/agent/availability',
      headers: { 'content-type': 'application/json', 'x-work-session-lease-id': 'l1' },
      body: '{"state":"AVAILABLE"}',
    },
    fetchFn,
  );
  assert.deepEqual(ok, { status: 200, body: '{"ok":true}' });
  assert.equal(seen[0]?.url, `${api}/api/v1/workspace/agent/availability`);
  assert.equal((seen[0]?.init.headers as Record<string, string>).authorization, 'Bearer tok');

  const refused = [
    { method: 'GET', path: '/api/v1/me' },
    { method: 'GET', path: 'https://evil.example/api/v1/me/work-session' },
    { method: 'GET', path: '/api/v1/me/work-session/../../admin' },
    { method: 'PATCH', path: '/api/v1/me/work-session' },
    { method: 'GET', path: '/api/v1/me/work-session', headers: { authorization: 'Bearer x' } },
    { method: 'POST', path: '/api/v1/workspace/agent/interactions/abc/hangup' },
    // a method a route does not use
    { method: 'POST', path: '/api/v1/workspace/agent/snapshot' },
    { method: 'GET', path: '/api/v1/workspace/agent/availability' },
    { method: 'DELETE', path: '/api/v1/me/work-session/takeover' },
    { method: 'PUT', path: '/api/v1/me/work-session' },
  ];
  for (const request of refused) {
    assert.deepEqual(await forwardApi(api, 'tok', request, fetchFn), { status: 400, body: '' });
  }
  assert.equal(seen.length, 1);
});

test('#1340: the work session routes and wrap-up are allowed', () => {
  for (const [method, path] of [
    ['GET', '/api/v1/me/work-session'],
    ['POST', '/api/v1/me/work-session'],
    ['POST', '/api/v1/me/work-session/takeover'],
    ['DELETE', '/api/v1/me/work-session'],
    ['GET', '/api/v1/workspace/agent/snapshot'],
    ['PUT', '/api/v1/workspace/agent/voice-devices/active'],
    ['POST', '/api/v1/workspace/agent/crm-screen-pop'],
    ['POST', '/api/v1/workspace/agent/interactions/5f0f3a1e-2b55-4c1e-9d2a-0b1c2d3e4f50/wrapup-v1'],
    [
      'GET',
      '/api/v1/workspace/agent/interactions/5f0f3a1e-2b55-4c1e-9d2a-0b1c2d3e4f50/dispositions',
    ],
  ] as const)
    assert.equal(apiRequestAllowed({ method, path }), true, `${method} ${path}`);
});

test('#1340: an unreachable server is status 0, not an exception', async () => {
  const result = await forwardApi(
    api,
    'tok',
    { method: 'GET', path: '/api/v1/me/work-session' },
    (async () => {
      throw new Error('offline');
    }) as typeof fetch,
  );
  assert.deepEqual(result, { status: 0, body: '' });
});

test('#1340: a gateway path prefix of the API URL is kept, and redirects are refused', async () => {
  let seen: { url: string; init?: RequestInit } | undefined;
  await forwardApi(
    'https://gw.example.com/dcontact/',
    'tok',
    { method: 'GET', path: '/api/v1/me/work-session' },
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(url), init };
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(seen?.url, 'https://gw.example.com/dcontact/api/v1/me/work-session');
  assert.equal(seen?.init?.redirect, 'error');
});

test('#1340: the CRM page route takes only a POST', () => {
  assert.equal(
    apiRequestAllowed({ method: 'GET', path: '/api/v1/workspace/agent/crm-screen-pop' }),
    false,
  );
  assert.equal(
    apiRequestAllowed({ method: 'POST', path: '/api/v1/workspace/agent/crm-screen-pop/x' }),
    false,
  );
});

test('#1340: every route the shared Agent API client calls is on the allowlist', async () => {
  const { createAgentApi } = await import('../../../../packages/agent-work/src/agent-api');
  const calls: { method: string; path: string }[] = [];
  const api = createAgentApi({
    apiUrl: 'https://api.example.com',
    authorizedFetch: async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  } as Parameters<typeof createAgentApi>[0]);
  const id = '5f0f3a1e-2b55-4c1e-9d2a-0b1c2d3e4f50';
  const attempts: Promise<unknown>[] = [
    api.snapshot(),
    api.chatWrapups(),
    api.notReadyReasons(),
    api.notReadyPolicy(),
    api.setState('lease', { state: 'AVAILABLE' }),
    api.attachDevice('lease', 'device'),
    api.dispositionChoices(id),
    api.wrapup({
      interactionId: id,
      policy: 'LEGACY',
      disposition: 'CUSTOMER_ASSISTED',
      note: '',
      commandId: 'c',
    }),
    api.wrapup({ interactionId: id, policy: 'VOICE_NOTE_V1', note: 'done', commandId: 'c' }),
  ];
  await Promise.allSettled(attempts);
  assert.ok(calls.length >= 9, `only ${calls.length} calls were recorded`);
  for (const { method, path } of calls)
    assert.equal(apiRequestAllowed({ method, path }), true, `${method} ${path}`);
});
