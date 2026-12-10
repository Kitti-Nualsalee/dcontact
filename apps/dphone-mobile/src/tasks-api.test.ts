import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentApiError } from './agent-api';
import {
  blockedKey,
  createTasksApi,
  dialable,
  inCall,
  parseCallbackOptions,
  parseCallbacks,
  parseDialResult,
  parseHistory,
  parsePreview,
  parseSummary,
  taskErrorKey,
  type PreviewRecord,
} from './tasks-api';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeApi(respond: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createTasksApi({
    apiUrl: 'https://api.example.test/',
    authorizedFetch: async (url, init) => {
      calls.push({ url, init });
      const { status, body } = respond(url, init);
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    },
  });
  return { api, calls };
}

const callback = (n: number, extra: Record<string, unknown> = {}) => ({
  id: ID(n),
  version: 1,
  state: 'SCHEDULED',
  contactId: ID(90),
  contactName: `Customer ${n}`,
  number: '1990',
  customerVisible: true,
  note: null,
  requestedFor: `2026-12-03T0${n}:00:00.000Z`,
  expiresAt: '2026-12-04T00:00:00.000Z',
  due: false,
  team: false,
  mine: true,
  createdByName: 'Agent',
  lastReasonCode: null,
  attemptCount: 0,
  ...extra,
});

const record = (extra: Record<string, unknown> = {}) => ({
  id: ID(7),
  campaignId: ID(8),
  contactId: ID(9),
  status: 'HELD',
  attempts: 1,
  nextAttemptAt: null,
  lastReasonCode: 'NO_ANSWER',
  lastDisposition: null,
  version: 3,
  campaign: { id: ID(8), name: 'Renewal', purpose: 'SERVICE', maxAttempts: 3 },
  contactName: 'Somchai',
  numbers: [
    { identityId: ID(10), value: null, dialable: false },
    { identityId: ID(11), value: '1991', dialable: true },
  ],
  customerVisible: true,
  heldUntil: '2026-12-03T10:00:00.000Z',
  interactionId: null,
  ...extra,
});

test('callbacks: due ones first, then by time; broken items are dropped', () => {
  const items = parseCallbacks({
    items: [
      callback(3),
      callback(5, { due: true }),
      callback(1),
      callback(2, { due: true }),
      { ...callback(4), id: 'not-a-uuid' },
      { ...callback(6), state: 'DONE' },
      { ...callback(8), requestedFor: 'soon' },
    ],
    serverTime: '2026-12-03T06:00:00.000Z',
  });
  assert.deepEqual(
    items.map((item) => [item.id, item.due]),
    [
      [ID(2), true],
      [ID(5), true],
      [ID(1), false],
      [ID(3), false],
    ],
  );
  assert.equal(items[0]?.contactName, 'Customer 2');
  assert.throws(() => parseCallbacks({}), AgentApiError);
});

test('a callback the team may not see keeps no name or number', () => {
  const [item] = parseCallbacks({
    items: [callback(1, { contactName: null, number: null, customerVisible: false })],
  });
  assert.equal(item?.contactName, null);
  assert.equal(item?.number, null);
});

test('preview: a held record keeps hidden numbers by id; none is null; broken is an error', () => {
  const held = parsePreview({ record: record() });
  assert.equal(held?.status, 'HELD');
  assert.equal(held?.campaign.name, 'Renewal');
  assert.deepEqual(held && dialable(held).map((number) => number.identityId), [ID(11)]);
  assert.equal(held?.numbers[0]?.value, null);
  assert.equal(parsePreview({ record: null }), null);
  assert.throws(() => parsePreview({}), AgentApiError);
  assert.throws(() => parsePreview({ record: { ...record(), status: 'LOST' } }), AgentApiError);
  assert.equal(inCall(parsePreview({ record: record({ status: 'DIALING' }) })), true);
  assert.equal(inCall(held), false);
  assert.equal(inCall(null), false);
});

test('dial results: deferred takes the new time from either endpoint', () => {
  assert.deepEqual(parseDialResult({ status: 'DIALING', interactionId: ID(1) }), {
    status: 'DIALING',
  });
  assert.deepEqual(
    parseDialResult({
      status: 'DEFERRED',
      reasonCode: 'QUIET_HOURS',
      requestedFor: '2026-12-03T09:00:00.000Z',
    }),
    { status: 'DEFERRED', reasonCode: 'QUIET_HOURS', at: '2026-12-03T09:00:00.000Z' },
  );
  assert.deepEqual(
    parseDialResult({
      status: 'DEFERRED',
      reasonCode: 'QUIET_HOURS',
      nextAttemptAt: '2026-12-03T10:00:00.000Z',
    }),
    { status: 'DEFERRED', reasonCode: 'QUIET_HOURS', at: '2026-12-03T10:00:00.000Z' },
  );
  assert.deepEqual(parseDialResult({ status: 'BLOCKED', reasonCode: 'DNC' }), {
    status: 'BLOCKED',
    reasonCode: 'DNC',
  });
  assert.throws(() => parseDialResult({ status: 'MAYBE' }), AgentApiError);
});

test('a blocked dial names its reason in words, never the code', () => {
  assert.equal(blockedKey('CONSENT_MISSING'), 'blockedConsent');
  assert.equal(blockedKey('IDENTITY_UNVERIFIED'), 'blockedIdentity');
  assert.equal(blockedKey('DNC'), 'blocked');
  assert.equal(blockedKey(''), 'blocked');
});

test('history and today: unknown dispositions read as none', () => {
  assert.deepEqual(
    parseHistory({
      items: [
        {
          interactionId: ID(1),
          channel: 'VOICE',
          startedAt: '2026-12-03T01:00:00.000Z',
          endedAt: '2026-12-03T01:05:00.000Z',
          disposition: 'CUSTOMER_ASSISTED',
          recordedAt: '2026-12-03T01:06:00.000Z',
        },
        { interactionId: ID(2), recordedAt: 'never' },
        {
          interactionId: ID(3),
          channel: 'WEBCHAT',
          endedAt: null,
          disposition: '<b>',
          recordedAt: '2026-12-03T02:00:00.000Z',
        },
      ],
      nextCursor: null,
    }),
    [
      {
        interactionId: ID(1),
        channel: 'VOICE',
        endedAt: '2026-12-03T01:05:00.000Z',
        recordedAt: '2026-12-03T01:06:00.000Z',
        disposition: 'CUSTOMER_ASSISTED',
      },
      {
        interactionId: ID(3),
        channel: 'WEBCHAT',
        endedAt: null,
        recordedAt: '2026-12-03T02:00:00.000Z',
        disposition: null,
      },
    ],
  );
  assert.deepEqual(
    parseSummary({
      completed: 4,
      byDisposition: [
        { disposition: 'CUSTOMER_ASSISTED', count: 3 },
        { disposition: null, count: 1 },
      ],
    }),
    {
      completed: 4,
      byDisposition: [
        { disposition: 'CUSTOMER_ASSISTED', count: 3 },
        { disposition: null, count: 1 },
      ],
    },
  );
  assert.throws(() => parseHistory({ items: 'x' }), AgentApiError);
});

test('refusals map to what the Agent can do about them', () => {
  const key = (code: string) => taskErrorKey(new AgentApiError(409, code));
  assert.equal(key('AGENT_NOT_AVAILABLE'), 'notReady');
  assert.equal(key('NO_WORK_SESSION'), 'noSession');
  assert.equal(key('VERSION_CONFLICT'), 'changed');
  assert.equal(key('CALLBACK_NOT_FOUND'), 'gone');
  assert.equal(key('NUMBER_NOT_DIALABLE'), 'notDialable');
  assert.equal(key('SOMETHING_NEW'), 'failed');
  assert.equal(taskErrorKey(new Error('offline')), 'failed');
});

test('calls send the version they act on and the command id of the Agent', async () => {
  const { api, calls } = fakeApi((url) => {
    if (url.endsWith('/dial'))
      return { status: 200, body: { status: 'DIALING', interactionId: ID(1) } };
    if (url.endsWith('/next')) return { status: 200, body: { record: record() } };
    if (url.includes('/history/summary'))
      return { status: 200, body: { completed: 0, byDisposition: [] } };
    if (url.includes('/history')) return { status: 200, body: { items: [], nextCursor: null } };
    return { status: 200, body: { items: [callback(1)] } };
  });
  const [item] = await api.callbacks();
  assert.ok(item);
  assert.deepEqual(await api.dialCallback(item, 'cmd-1'), { status: 'DIALING' });
  const held = (await api.nextRecord()) as PreviewRecord;
  await api.dialRecord(held, ID(11));
  await api.recentWork();
  await api.today();
  assert.deepEqual(
    calls.map((call) => [call.init.method, call.url.replace('https://api.example.test', '')]),
    [
      ['GET', '/api/v1/workspace/agent/callbacks'],
      ['POST', `/api/v1/workspace/agent/callbacks/${ID(1)}/dial`],
      ['POST', '/api/v1/workspace/agent/preview/next'],
      ['POST', `/api/v1/workspace/agent/preview/records/${ID(7)}/dial`],
      ['GET', '/api/v1/workspace/agent/history?limit=10'],
      ['GET', '/api/v1/workspace/agent/history/summary?period=today'],
    ],
  );
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {
    commandId: 'cmd-1',
    expectedVersion: 1,
  });
  assert.deepEqual(JSON.parse(String(calls[3]?.init.body)), {
    expectedVersion: 3,
    identityId: ID(11),
  });
});

test('scheduling, moving and cancelling name the version and the command', async () => {
  const { api, calls } = fakeApi((url) =>
    url.includes('/options')
      ? {
          status: 200,
          body: {
            contactName: 'Somchai',
            customerVisible: true,
            numbers: [
              { identityId: ID(11), value: '1990', dialable: true },
              // the team may not see it, but may call it
              { identityId: ID(12), value: null, dialable: true },
              { identityId: 'broken', value: '1', dialable: true },
            ],
            queue: { id: ID(5), name: 'Care' },
            existingCallbackId: null,
          },
        }
      : { status: 200, body: { callbackId: ID(1), version: 2 } },
  );
  assert.deepEqual(await api.callbackOptions(ID(3)), {
    contactName: 'Somchai',
    customerVisible: true,
    numbers: [
      { identityId: ID(11), value: '1990', dialable: true },
      { identityId: ID(12), value: null, dialable: true },
    ],
    hasQueue: true,
    exists: false,
  });
  const at = '2026-12-08T02:00:00.000Z';
  await api.scheduleCallback(
    { interactionId: ID(3), identityId: ID(11), requestedFor: at, note: '  ' },
    'c1',
  );
  const [item] = parseCallbacks({ items: [callback(1)] });
  assert.ok(item);
  await api.rescheduleCallback(item, at, 'c2');
  await api.cancelCallback(item, 'c3');
  const base = 'https://api.example.test/api/v1/workspace/agent/callbacks';
  assert.deepEqual(
    calls.slice(1).map((call) => [call.url, JSON.parse(String(call.init.body))]),
    [
      [
        base,
        {
          interactionId: ID(3),
          identityId: ID(11),
          requestedFor: at,
          note: null,
          commandId: 'c1',
        },
      ],
      [`${base}/${ID(1)}/reschedule`, { commandId: 'c2', expectedVersion: 1, requestedFor: at }],
      [`${base}/${ID(1)}/cancel`, { commandId: 'c3', expectedVersion: 1 }],
    ],
  );
});

test('Governance says why a callback may not be scheduled', async () => {
  const { api } = fakeApi(() => ({
    status: 409,
    body: { code: 'GOVERNANCE_BLOCKED', field: 'CONSENT_REQUIRED' },
  }));
  await assert.rejects(api.callbackOptions(ID(3)), (error: unknown) => {
    assert.equal(taskErrorKey(error), 'blockedConsent');
    return true;
  });
  assert.equal(taskErrorKey(new AgentApiError(409, 'CONTACT_REQUIRED')), 'contactRequired');
  assert.equal(taskErrorKey(new AgentApiError(409, 'CALLBACK_EXISTS')), 'exists');
});

test('a refusal carries the server code; a skip needs a known reason', async () => {
  const { api } = fakeApi(() => ({ status: 409, body: { code: 'AGENT_NOT_AVAILABLE' } }));
  const [item] = parseCallbacks({ items: [callback(1)] });
  assert.ok(item);
  await assert.rejects(api.dialCallback(item, 'cmd'), (error: unknown) => {
    assert.ok(error instanceof AgentApiError);
    assert.equal(error.code, 'AGENT_NOT_AVAILABLE');
    return true;
  });
  const held = parsePreview({ record: record() }) as PreviewRecord;
  await assert.rejects(
    api.skipRecord(held, 'BORED' as never),
    (error: unknown) => error instanceof AgentApiError && error.code === 'VALIDATION_FAILED',
  );
});

test('callback options from an older API read as a customer the team may not see', () => {
  assert.equal(parseCallbackOptions({ contactName: null, numbers: [] }).customerVisible, false);
});
