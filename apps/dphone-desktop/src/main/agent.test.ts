import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCallWork, serverHasAgent } from './agent';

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
