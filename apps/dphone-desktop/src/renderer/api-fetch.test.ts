import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeFetch } from './api-fetch';

test('#1340: only the path and query of the URL reach the main process', async () => {
  const sent: unknown[] = [];
  const fetchFn = bridgeFetch(async (request) => {
    sent.push(request);
    return { status: 201, body: '{"leaseId":"l1"}' };
  });
  const response = await fetchFn('https://api.example.test/api/v1/me/work-session?x=1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"surface":"dphone"}',
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { leaseId: 'l1' });
  assert.deepEqual(sent, [
    {
      method: 'POST',
      path: '/api/v1/me/work-session?x=1',
      headers: { 'content-type': 'application/json' },
      body: '{"surface":"dphone"}',
    },
  ]);
});

test('#1340: 204 has no body, and signed-out or unreachable is a network error', async () => {
  const empty = bridgeFetch(async () => ({ status: 204, body: '' }));
  assert.equal((await empty('https://a.test/x', { method: 'DELETE' })).status, 204);
  for (const answer of [null, { status: 0, body: '' }])
    await assert.rejects(bridgeFetch(async () => answer)('https://a.test/x', {}), TypeError);
});

test('#1340: the path prefix of the API URL is not sent', async () => {
  const sent: string[] = [];
  const fetchFn = bridgeFetch(async (request) => {
    sent.push(request.path);
    return { status: 200, body: '{}' };
  }, 'https://gw.example.com/dcontact');
  await fetchFn('https://gw.example.com/dcontact/api/v1/me/work-session', {});
  assert.deepEqual(sent, ['/api/v1/me/work-session']);
});
