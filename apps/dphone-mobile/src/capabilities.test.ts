import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serverCustomerWork } from './capabilities';

const answer = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('#1164: customerWork comes from the capabilities answer', async () => {
  const api = 'https://api.example.com';
  const work = (status: number, body: unknown) => serverCustomerWork(api, answer(status, body));
  assert.equal(await work(200, { customerWork: false, phone: true }), false);
  assert.equal(await work(200, { customerWork: true, phone: true }), true);
  assert.equal(await work(200, { phone: true }), undefined);
  assert.equal(await work(404, {}), undefined, 'an older server: keep the work-session signal');
  assert.equal(await work(403, {}), undefined);
  assert.equal(
    await serverCustomerWork(api, async () => {
      throw new Error('offline');
    }),
    undefined,
  );
});

test('#1164: the request goes to the capabilities route', async () => {
  let seen: string | undefined;
  await serverCustomerWork('https://api.example.com/', async (url) => {
    seen = url;
    return new Response('{}', { status: 200 });
  });
  assert.equal(seen, 'https://api.example.com/api/v1/me/capabilities');
});
