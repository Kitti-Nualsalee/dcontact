import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AgentApiError,
  createAgentApi,
  parseReasons,
  parseChatWrapups,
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

test('a snapshot says why the system set Not Ready, and nothing it does not know', () => {
  const reason = (agent: object) => parseSnapshot({ agent, interaction: null }).systemReason;
  assert.equal(reason({ state: 'BREAK', systemReason: 'MISSED_OFFERS' }), 'MISSED_OFFERS');
  assert.equal(reason({ state: 'BREAK', systemReason: 'SOMETHING_NEW' }), null);
  assert.equal(reason({ state: 'AVAILABLE', systemReason: 'MISSED_OFFERS' }), null);
});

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
        flowData: [{ key: 'member', label: 'Member number', value: 1234567 }, { key: 'broken' }],
      },
    }),
    {
      state: 'BREAK',
      reasonCode: 'LUNCH',
      systemReason: null,
      interaction: {
        id: 'i-1',
        state: 'WRAPUP',
        caller: '0895550111',
        offer: null,
        wrapupPolicy: 'VOICE_NOTE_V1',
        outbound: true,
        callback: true,
        queue: 'Sales',
        flowData: [{ key: 'member', label: 'Member number', value: '1234567' }],
      },
      features: { callbacks: false, preview: false, webchat: false },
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
    systemReason: null,
    interaction: null,
    features: { callbacks: false, preview: false, webchat: false },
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
      capabilities: { agentCallbacksV1: 1, outboundPreviewV1: 1, webchatV1: 1 },
      agent: { state: 'AVAILABLE' },
      interaction: null,
    }).features,
    { callbacks: true, preview: true, webchat: true },
  );
  // only version 1 is understood; anything else stays off
  assert.deepEqual(
    parseSnapshot({
      capabilities: { agentCallbacksV1: 2, outboundPreviewV1: true },
      agent: { state: 'AVAILABLE' },
    }).features,
    { callbacks: false, preview: false, webchat: false },
  );
});

test('#1340 the chats waiting for their result are read from the chat list, and only those', () => {
  assert.deepEqual(
    parseChatWrapups({
      maxChatsPerAgent: 3,
      chats: [
        {
          interactionId: 'a1',
          channel: 'WEBCHAT',
          state: 'WRAPUP',
          visitorLabel: 'AB12',
          queueName: 'Sales',
        },
        {
          interactionId: 'a2',
          channel: 'LINE',
          state: 'ACTIVE',
          visitorLabel: 'X',
          queueName: null,
        },
        {
          interactionId: 'a3',
          channel: 'LINE',
          state: 'WRAPUP',
          visitorLabel: 'Somchai',
          queueName: null,
        },
        { interactionId: 'a4', channel: 'EMAIL', state: 'WRAPUP' },
        { channel: 'WEBCHAT', state: 'WRAPUP' },
      ],
    }),
    [
      { id: 'a1', channel: 'WEBCHAT', label: 'AB12', queue: 'Sales' },
      { id: 'a3', channel: 'LINE', label: 'Somchai', queue: null },
    ],
  );
  assert.throws(() => parseChatWrapups({}), AgentApiError);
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

test('AM3 a wrap-up body carries the dispositionId, the kind, or neither, never both', async () => {
  const { api, calls } = fakeApi(() => ({ status: 200, body: {} }));
  const base = {
    interactionId: 'i-1',
    policy: 'VOICE_NOTE_V1' as const,
    note: 'n',
    commandId: 'c',
  };
  await api.wrapup({ ...base, dispositionId: 'd-1' });
  await api.wrapup({ ...base, disposition: 'FOLLOW_UP_REQUIRED' });
  await api.wrapup(base);
  assert.deepEqual(
    calls.map((call) => JSON.parse(String(call.init.body))),
    [
      { dispositionId: 'd-1', note: 'n', commandId: 'c' },
      { disposition: 'FOLLOW_UP_REQUIRED', note: 'n', commandId: 'c' },
      { note: 'n', commandId: 'c' },
    ],
  );
  await assert.rejects(
    api.wrapup({ ...base, disposition: 'CUSTOMER_ASSISTED', dispositionId: 'd' }),
    {
      code: 'VALIDATION_FAILED',
    },
  );
  // a LEGACY queue always needs the kind
  await assert.rejects(api.wrapup({ ...base, policy: 'LEGACY' }), { code: 'VALIDATION_FAILED' });
  assert.equal(calls.length, 3);
});

test('AM3 dispositions: 404 means none on this deployment, a list is parsed, other failures throw', async () => {
  const off = fakeApi(() => ({ status: 404, body: { code: 'NOT_FOUND' } }));
  assert.equal(await off.api.dispositionChoices('i/1'), null);
  assert.equal(
    off.calls[0]!.url,
    'https://api.example.test/api/v1/workspace/agent/interactions/i%2F1/dispositions',
  );
  const on = fakeApi(() => ({
    status: 200,
    body: {
      required: false,
      defaultDispositionId: 'd-2',
      dispositions: [
        {
          id: 'd-1',
          code: 'SOLD',
          name: { th: 'TH', en: 'Sold' },
          category: 'Sales',
          outcomeKind: 'CUSTOMER_ASSISTED',
        },
        {
          id: 'd-2',
          code: 'CALL_BACK',
          name: { th: 'TH', en: 'Call back' },
          category: null,
          outcomeKind: 'FOLLOW_UP_REQUIRED',
        },
      ],
      afterWork: { noteTemplate: 'Reason:', closesInSec: 60 },
    },
  }));
  const choices = await on.api.dispositionChoices('i-1');
  assert.equal(choices?.noteTemplate, 'Reason:');
  assert.ok(Math.abs(choices!.closesAt! - Date.now() - 60_000) < 5_000);
  assert.equal(choices?.defaultDispositionId, 'd-2');
  assert.deepEqual(
    choices?.dispositions.map((item) => item.category),
    ['Sales', null],
  );
  const down = fakeApi(() => ({ status: 500, body: {} }));
  await assert.rejects(down.api.dispositionChoices('i-1'), { status: 500 });
  const bad = fakeApi(() => ({ status: 200, body: { required: true, dispositions: [{}] } }));
  await assert.rejects(bad.api.dispositionChoices('i-1'), { code: 'MALFORMED_DISPOSITIONS' });
});

test('AM2.2: when the time is up a wrap-up without a note is sent, marked as such', async () => {
  const { api, calls } = fakeApi(() => ({ status: 200, body: {} }));
  const work = {
    interactionId: 'i-1',
    policy: 'VOICE_NOTE_V1' as const,
    dispositionId: 'd-1',
    note: '',
    commandId: 'c-1',
  };
  await assert.rejects(api.wrapup(work), { code: 'VALIDATION_FAILED' });
  await api.wrapup({ ...work, timedOut: true });
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    dispositionId: 'd-1',
    note: '',
    commandId: 'c-1',
    timedOut: true,
  });
});

test('#1340: the policy says whether a Not Ready reason is required, and Not Ready may go without one', async () => {
  const { api, calls } = fakeApi((url) =>
    url.endsWith('/not-ready-reasons')
      ? {
          status: 200,
          body: {
            reasons: [{ code: 'LUNCH', labelTh: 'Lunch TH', labelEn: 'Lunch' }],
            reasonRequired: false,
          },
        }
      : { status: 200, body: {} },
  );
  const policy = await api.notReadyPolicy();
  assert.equal(policy.reasonRequired, false);
  assert.equal(policy.reasons.length, 1);
  await api.setState(LEASE, { state: 'BREAK' });
  assert.deepEqual(JSON.parse(String(calls.at(-1)?.init.body)), { state: 'BREAK' });
});

test('#1340: an older server without `reasonRequired` still requires a reason', async () => {
  const { api } = fakeApi(() => ({ status: 200, body: { reasons: [] } }));
  assert.equal((await api.notReadyPolicy()).reasonRequired, true);
});
