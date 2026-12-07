import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AgentApiError,
  createAgentApi,
  parseReasons,
  parseSnapshot,
  wrapupNote,
} from './agent-api';

const LEASE = '5f0f3a1e-2b55-4c1e-9d2a-0b1c2d3e4f50';

function fakeApi(respond: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createAgentApi({
    apiUrl: 'https://api.example.test/',
    authorizedFetch: async (url, init) => {
      calls.push({ url, init });
      const { status, body } = respond(url, init);
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    },
  });
  return { api, calls };
}

test('a snapshot keeps the state and the call in hand with its wrap-up policy', () => {
  assert.deepEqual(
    parseSnapshot({
      capabilities: { voiceWrapupV1: 1 },
      agent: { state: 'BREAK', reasonCode: 'LUNCH' },
      interaction: {
        id: 'i-1',
        state: 'WRAPUP',
        caller: '0895550111',
        voiceWrapupPolicy: 'VOICE_NOTE_V1',
        direction: 'OUTBOUND',
        callback: true,
        queue: { id: 'q-1', name: 'Sales' },
      },
    }),
    {
      state: 'BREAK',
      reasonCode: 'LUNCH',
      interaction: {
        id: 'i-1',
        state: 'WRAPUP',
        caller: '0895550111',
        wrapupPolicy: 'VOICE_NOTE_V1',
        outbound: true,
        callback: true,
        queue: 'Sales',
      },
      features: { callbacks: false, preview: false },
    },
  );
  // the capability flag says nothing about this call: its queue default is LEGACY
  assert.equal(
    parseSnapshot({
      capabilities: { voiceWrapupV1: 1 },
      agent: { state: 'ACW' },
      interaction: { id: 'i-2', state: 'WRAPUP', caller: null },
    }).interaction?.wrapupPolicy,
    'LEGACY',
  );
  assert.deepEqual(parseSnapshot({ agent: { state: 'AVAILABLE' }, interaction: null }), {
    state: 'AVAILABLE',
    reasonCode: null,
    interaction: null,
    features: { callbacks: false, preview: false },
  });
  assert.equal(
    parseSnapshot({ agent: { state: 'AVAILABLE' }, interaction: { id: 1 } }).interaction,
    null,
  );
  assert.throws(() => parseSnapshot({ agent: { state: 'DANCING' } }), AgentApiError);
});

test('the Work tab features follow the capabilities of the deployment', () => {
  assert.deepEqual(
    parseSnapshot({
      capabilities: { agentCallbacksV1: 1, outboundPreviewV1: 1 },
      agent: { state: 'AVAILABLE' },
      interaction: null,
    }).features,
    { callbacks: true, preview: true },
  );
  // only version 1 is understood; anything else stays off
  assert.deepEqual(
    parseSnapshot({
      capabilities: { agentCallbacksV1: 2, outboundPreviewV1: true },
      agent: { state: 'AVAILABLE' },
    }).features,
    { callbacks: false, preview: false },
  );
});

test('Not Ready reasons keep only well-formed entries', () => {
  assert.deepEqual(
    parseReasons({
      reasons: [
        { code: 'LUNCH', labelTh: 'lunch-th', labelEn: 'Lunch', extra: 1 },
        { code: 'bad code', labelTh: 'x', labelEn: 'x' },
        { code: 'MEETING', labelTh: 'meeting-th' },
      ],
    }),
    [{ code: 'LUNCH', labelTh: 'lunch-th', labelEn: 'Lunch' }],
  );
  assert.throws(() => parseReasons({}), AgentApiError);
});

test('a wrap-up note is 1 to 2000 characters after trimming', () => {
  assert.equal(wrapupNote('  helped  '), 'helped');
  assert.equal(wrapupNote('   '), undefined);
  assert.equal(wrapupNote('a'.repeat(2000))?.length, 2000);
  assert.equal(wrapupNote('a'.repeat(2001)), undefined);
});

test('state changes name the lease; errors carry the server code', async () => {
  const { api, calls } = fakeApi((url) =>
    url.endsWith('/availability')
      ? { status: 200, body: {} }
      : { status: 409, body: { code: 'VOICE_DEVICE_BUSY' } },
  );
  await api.setState(LEASE, { state: 'BREAK', reasonCode: 'LUNCH' });
  assert.equal(calls[0]!.url, 'https://api.example.test/api/v1/workspace/agent/availability');
  assert.equal(
    (calls[0]!.init.headers as Record<string, string>)['x-work-session-lease-id'],
    LEASE,
  );
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    state: 'BREAK',
    reasonCode: 'LUNCH',
  });
  await assert.rejects(api.attachDevice(LEASE, 'device-1'), {
    code: 'VOICE_DEVICE_BUSY',
    status: 409,
  });
  await assert.rejects(api.setState(LEASE, { state: 'BREAK', reasonCode: 'no' }), {
    code: 'VALIDATION_FAILED',
  });
});

test('a wrap-up goes to wrapup-v1 with a trimmed note and no lease header', async () => {
  const { api, calls } = fakeApi(() => ({ status: 200, body: { status: 'APPLIED' } }));
  await api.wrapup({
    interactionId: 'i/1',
    policy: 'VOICE_NOTE_V1',
    disposition: 'FOLLOW_UP_REQUIRED',
    note: ' call back tomorrow ',
    commandId: '0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
  });
  assert.equal(
    calls[0]!.url,
    'https://api.example.test/api/v1/workspace/agent/interactions/i%2F1/wrapup-v1',
  );
  assert.equal(
    (calls[0]!.init.headers as Record<string, string>)['x-work-session-lease-id'],
    undefined,
  );
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    disposition: 'FOLLOW_UP_REQUIRED',
    note: 'call back tomorrow',
    commandId: '0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
  });
  await assert.rejects(
    api.wrapup({
      interactionId: 'i',
      policy: 'VOICE_NOTE_V1',
      disposition: 'CUSTOMER_ASSISTED',
      note: ' ',
      commandId: 'c',
    }),
    { code: 'VALIDATION_FAILED' },
  );
  assert.equal(calls.length, 1);
});

test('a LEGACY wrap-up sends the outcome only, to wrapup', async () => {
  const { api, calls } = fakeApi(() => ({ status: 200, body: {} }));
  await api.wrapup({
    interactionId: 'i-9',
    policy: 'LEGACY',
    disposition: 'CUSTOMER_ASSISTED',
    note: 'ignored for this policy',
    commandId: '0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
  });
  assert.equal(
    calls[0]!.url,
    'https://api.example.test/api/v1/workspace/agent/interactions/i-9/wrapup',
  );
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    disposition: 'CUSTOMER_ASSISTED',
    commandId: '0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
  });
});
