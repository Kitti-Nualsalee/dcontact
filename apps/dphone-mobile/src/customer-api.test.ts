import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCustomerApi, parseCustomer } from './customer-api';

const LEASE = '6f1c1e4e-1b1a-4c55-9c1e-2f0a0b0c0d0e';
const WORK = '1d2c3b4a-5e6f-4a1b-8c2d-3e4f5a6b7c8d';

function fakeApi(replies: { status: number; body: unknown }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createCustomerApi({
    apiUrl: 'https://api.test/',
    authorizedFetch: async (url, init) => {
      calls.push({ url, init });
      const reply = replies.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    },
  });
  return { api, calls };
}

test('a linked work item gives the name and company, trimmed; nothing else is kept', () => {
  assert.deepEqual(
    parseCustomer({
      state: 'LINKED',
      contact: { id: 'c', displayName: '  Somchai ', company: '' },
      revisions: { profile: '1' },
    }),
    { status: 'linked', name: 'Somchai', company: null },
  );
  assert.deepEqual(parseCustomer({ state: 'UNLINKED', canLink: false }), { status: 'unlinked' });
  for (const broken of [undefined, null, [], { state: 'LINKED' }, { state: 'OTHER' }])
    assert.deepEqual(parseCustomer(broken), { status: 'unavailable' });
});

test('the read carries the lease, and re-authenticates once when the server asks', async () => {
  const { api, calls } = fakeApi([
    { status: 401, body: { code: 'WORK_REAUTH_REQUIRED' } },
    { status: 201, body: { state: 'ACTIVE' } },
    {
      status: 200,
      body: { state: 'LINKED', contact: { displayName: 'Somchai', company: 'ACME' } },
    },
  ]);
  assert.deepEqual(await api.customer(WORK, LEASE), {
    status: 'linked',
    name: 'Somchai',
    company: 'ACME',
  });
  assert.deepEqual(
    calls.map((call) => [call.init.method ?? 'GET', call.url]),
    [
      ['GET', `https://api.test/api/v1/customer-360/work/${WORK}/customer`],
      ['POST', `https://api.test/api/v1/customer-360/work/${WORK}/reauthenticate`],
      ['GET', `https://api.test/api/v1/customer-360/work/${WORK}/customer`],
    ],
  );
  for (const call of calls)
    assert.equal((call.init.headers as Record<string, string>)['x-work-session-lease-id'], LEASE);
});

test('a tenant without the feature, or any failure, reads as unavailable and never retries', async () => {
  for (const reply of [
    { status: 403, body: { code: 'CUSTOMER_ACCESS_DENIED' } },
    { status: 503, body: { code: 'WORK_CUSTOMER_UNAVAILABLE' } },
    { status: 401, body: { code: 'SESSION_REQUIRED' } },
  ]) {
    const { api, calls } = fakeApi([reply]);
    assert.deepEqual(await api.customer(WORK, LEASE), { status: 'unavailable' });
    assert.equal(calls.length, 1);
  }
  // re-authentication refused (the tenant turned it off): one try, then unavailable
  const { api, calls } = fakeApi([
    { status: 401, body: { code: 'REAUTH_REQUIRED' } },
    { status: 403, body: { code: 'CUSTOMER_ACCESS_DENIED' } },
  ]);
  assert.deepEqual(await api.customer(WORK, LEASE), { status: 'unavailable' });
  assert.equal(calls.length, 2);
});
