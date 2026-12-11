import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serverHasAgent } from './agent';

const answer = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('#1112: only 404 AGENT_NOT_FOUND says the user has no Agent', async () => {
  const api = 'https://api.example.com';
  assert.equal(await serverHasAgent(api, 't', answer(404, { code: 'AGENT_NOT_FOUND' })), false);
  assert.equal(await serverHasAgent(api, 't', answer(200, { holder: null })), true);
  assert.equal(await serverHasAgent(api, 't', answer(404, { code: 'OTHER' })), undefined);
  assert.equal(await serverHasAgent(api, 't', answer(503, {})), undefined);
  assert.equal(
    await serverHasAgent(api, 't', async () => {
      throw new Error('offline');
    }),
    undefined,
  );
});

test('#1112: the request goes to the work-session API with the bearer token', async () => {
  let seen: { url: string; auth: string | null } | undefined;
  await serverHasAgent('https://api.example.com/', 'abc', async (url, init) => {
    seen = { url: String(url), auth: new Headers(init?.headers).get('authorization') };
    return new Response('{}', { status: 200 });
  });
  assert.deepEqual(seen, {
    url: 'https://api.example.com/api/v1/me/work-session',
    auth: 'Bearer abc',
  });
});
