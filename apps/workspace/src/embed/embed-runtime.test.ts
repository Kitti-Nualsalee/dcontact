import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ActivityMessage,
  CallRequestMessage,
  DphoneToHostMessage,
} from '@d-contact/dphone-embed';
import { EmbedRuntime, type PrefillState } from './embed-runtime.js';

const HOST = 'https://crm.example.test';
const interaction = {
  id: 'int-1',
  state: 'WRAPUP' as const,
  direction: 'INBOUND' as const,
  version: '3',
  caller: '0812345678',
  queue: { id: 'q-1', name: 'Customer service' },
  offerExpiresAt: null,
  answeredAt: '2026-09-28T10:00:00.000Z',
  endedAt: '2026-09-28T10:03:05.000Z',
};

function runtime(
  options: {
    screenPopLevel?: 'off' | 'ids' | 'contact';
    respond?: (url: string, init: RequestInit) => Response | Promise<Response>;
  } = {},
) {
  const sent: DphoneToHostMessage[] = [];
  const activities: ActivityMessage[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  let id = 0;
  const rt = new EmbedRuntime({
    apiBaseUrl: 'https://api.dcontact.test',
    hostOrigin: HOST,
    screenPopLevel: options.screenPopLevel ?? 'ids',
    authorizedFetch: async (url, init) => {
      requests.push({ url, init });
      return options.respond ? options.respond(url, init) : Response.json({}, { status: 500 });
    },
    send: (message) => (sent.push(message), true),
    enqueueActivity: (message) => activities.push(message),
    requestId: () => `gen-${++id}`,
    now: () => new Date('2026-09-28T10:05:00.000Z'),
  });
  return { rt, sent, activities, requests };
}

const call = (requestId: string): CallRequestMessage => ({
  v: 1,
  type: 'dphone.call',
  requestId,
  number: '0812345678',
});

test('dphone.call from the host only fills in the number (prefilled) — no server call until the agent presses call', () => {
  const r = runtime();
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  assert.equal(r.rt.state.phase, 'prefilled');
  assert.deepEqual(r.sent, [
    { v: 1, type: 'dphone.call.result', requestId: 'h1', status: 'prefilled', blocked: false },
  ]);
  assert.equal(r.requests.length, 0);
});

test('no lease yet → unavailable immediately; a new request replaces the old one (the old gets cancelled)', () => {
  const r = runtime();
  r.rt.prefillFromHost(call('h0'));
  const first = r.sent.at(-1)!;
  assert.equal(first.type === 'dphone.call.result' && first.status, 'unavailable');
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  r.rt.prefillFromHost(call('h2'));
  const statuses = r.sent.map((m) =>
    m.type === 'dphone.call.result' ? [m.requestId, m.status] : [],
  );
  assert.deepEqual(statuses.slice(1), [
    ['h1', 'prefilled'],
    ['h1', 'cancelled'],
    ['h2', 'prefilled'],
  ]);
});

test('agent presses call → calls click-to-call with the lease header, then sends the server result to the host', async () => {
  const blocked = {
    v: 1,
    type: 'dphone.call.result',
    requestId: 'h1',
    status: 'blocked',
    blocked: true,
    reasonCode: 'QUIET_HOURS',
    decisionId: 'dec-1',
  };
  const r = runtime({
    respond: () => Response.json({ status: 'result', hostOrigin: HOST, message: blocked }),
  });
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  await r.rt.dial();
  const [request] = r.requests;
  assert.equal(request!.url, 'https://api.dcontact.test/api/v1/workspace/agent/click-to-call');
  assert.equal(new Headers(request!.init.headers).get('x-work-session-lease-id'), 'lease-1');
  assert.deepEqual(JSON.parse(String(request!.init.body)), {
    requestId: 'h1',
    number: '0812345678',
  });
  assert.deepEqual(r.sent.at(-1), blocked);
  assert.equal(r.rt.state.phase, 'result');
});

const dialling = () =>
  runtime({
    respond: () =>
      Response.json({
        status: 'result',
        hostOrigin: HOST,
        message: {
          v: 1,
          type: 'dphone.call.result',
          requestId: 'h1',
          status: 'dialing',
          blocked: false,
        },
      }),
  });
const live = {
  ...interaction,
  state: 'ASSIGNED' as const,
  direction: 'OUTBOUND' as const,
  clickToCall: true,
  answeredAt: null,
  endedAt: null,
};

test('#1359 closing the prompt of a submitted call never cancels it', async () => {
  const r = dialling();
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  await r.rt.dial();
  const sent = r.sent.length;
  r.rt.cancel();
  assert.equal(r.rt.state.phase, 'idle');
  assert.equal(r.requests.length, 1);
  assert.equal(r.sent.length, sent);
});

test('#1359 the prompt gives way to the call card, also when the card came first', async () => {
  const r = dialling();
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  await r.rt.dial();
  r.rt.onCallEvent({ type: 'offered', interaction: live });
  assert.equal(r.rt.state.phase, 'idle');

  r.rt.prefillFromHost(call('h2'));
  const dial = r.rt.dial();
  r.rt.onCallEvent({ type: 'offered', interaction: live });
  await dial;
  assert.equal(r.rt.state.phase, 'idle');
});

test('#1359 a call that did not connect offers the same number again, and the Agent still presses call', () => {
  const r = runtime();
  r.rt.setLease('lease-1');
  r.rt.onCallEvent({ type: 'dial.ended', interaction: live, outcome: 'busy' });
  const ended = r.rt.state;
  assert.equal(ended.phase === 'unanswered' && ended.outcome, 'busy');
  r.rt.redial();
  // the assertion above narrowed the getter's type
  const state = r.rt.state as PrefillState;
  assert.equal(state.phase === 'prefilled' && state.request.number, live.caller);
  assert.equal(r.requests.length, 0);
});

const endings = (sent: DphoneToHostMessage[]) =>
  sent.flatMap((m) =>
    m.type === 'dphone.call.ended' ? [[m.requestId, m.interactionId, m.outcome]] : [],
  );

test('the host that was told dialing hears how the call ended, once and with its own request', async () => {
  const r = dialling();
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  await r.rt.dial();
  r.rt.onCallEvent({ type: 'offered', interaction: live });
  r.rt.onCallEvent({ type: 'dial.ended', interaction: live, outcome: 'no_answer' });
  assert.deepEqual(endings(r.sent), [['h1', 'int-1', 'no_answer']]);

  // an answered call has no "call again"; its details follow with the activity
  r.rt.prefillFromHost(call('h2'));
  await r.rt.dial();
  const next = { ...live, id: 'int-2' };
  r.rt.onCallEvent({ type: 'offered', interaction: next });
  r.rt.onCallEvent({ type: 'dial.ended', interaction: next, outcome: 'connected' });
  assert.deepEqual(endings(r.sent).at(-1), ['h2', 'int-2', 'connected']);
  assert.equal(r.rt.state.phase, 'idle');
});

test('a call that ends before the dial is answered is told after `dialing`; an older call keeps its own request', async () => {
  const r = dialling();
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  const dial = r.rt.dial();
  r.rt.onCallEvent({ type: 'offered', interaction: live });
  r.rt.onCallEvent({ type: 'dial.ended', interaction: live, outcome: 'busy' });
  assert.deepEqual(endings(r.sent), []);
  await dial;
  assert.deepEqual(
    r.sent.slice(-2).map((m) => m.type),
    ['dphone.call.result', 'dphone.call.ended'],
  );
  assert.equal(r.rt.state.phase, 'unanswered');

  // the outcome of the call before arrives while the next one is being dialled
  r.rt.prefillFromHost(call('h2'));
  await r.rt.dial();
  r.rt.onCallEvent({ type: 'offered', interaction: { ...live, id: 'int-2' } });
  r.rt.prefillFromHost(call('h3'));
  const third = r.rt.dial();
  r.rt.onCallEvent({
    type: 'dial.ended',
    interaction: { ...live, id: 'int-2' },
    outcome: 'no_answer',
  });
  assert.deepEqual(endings(r.sent).at(-1), ['h2', 'int-2', 'no_answer']);
  await third;

  // the Agent already has the next call: the host is told, but no prompt takes the keyboard from it
  const busy = dialling();
  busy.rt.setLease('lease-1');
  busy.rt.prefillFromHost(call('h1'));
  await busy.rt.dial();
  busy.rt.onCallEvent({ type: 'offered', interaction: live });
  busy.rt.onCallEvent({
    type: 'dial.ended',
    interaction: live,
    outcome: 'no_answer',
    superseded: true,
  });
  assert.deepEqual(endings(busy.sent), [['h1', 'int-1', 'no_answer']]);
  assert.equal(busy.rt.state.phase, 'idle');

  // the end is said at once; the reason only changes the words, and not after the Agent closed the prompt
  const said = dialling();
  said.rt.setLease('lease-1');
  said.rt.prefillFromHost(call('h1'));
  await said.rt.dial();
  said.rt.onCallEvent({ type: 'offered', interaction: live });
  said.rt.onCallEvent({ type: 'dial.over', interaction: live });
  assert.equal(said.rt.state.phase === 'unanswered' && said.rt.state.outcome, 'not_connected');
  assert.deepEqual(endings(said.sent), []);
  said.rt.onCallEvent({ type: 'dial.ended', interaction: live, outcome: 'busy' });
  assert.equal(said.rt.state.phase === 'unanswered' && said.rt.state.outcome, 'busy');
  // the next queue call closes it
  const queued = { ...live, id: 'int-3', clickToCall: undefined };
  said.rt.onCallEvent({ type: 'offered', interaction: queued });
  assert.equal(said.rt.state.phase, 'idle');
  const closed = { ...live, id: 'int-4' };
  said.rt.onCallEvent({ type: 'dial.over', interaction: closed });
  said.rt.cancel();
  said.rt.onCallEvent({ type: 'dial.ended', interaction: closed, outcome: 'busy' });
  assert.equal(said.rt.state.phase, 'idle');

  // reloaded during the call, and a dial made after that: the call is not given that request
  const later = dialling();
  later.rt.setLease('lease-1');
  later.rt.onCallEvent({ type: 'offered', interaction: live });
  later.rt.prefillFromHost(call('h9'));
  await later.rt.dial();
  later.rt.onCallEvent({ type: 'answered', interaction: live });
  later.rt.onCallEvent({ type: 'dial.ended', interaction: live, outcome: 'connected' });
  assert.deepEqual(endings(later.sent), [[undefined, 'int-1', 'connected']]);

  // reloaded during the call: the request is not known anymore
  const reloaded = runtime();
  reloaded.rt.setLease('lease-1');
  reloaded.rt.onCallEvent({ type: 'dial.ended', interaction: live, outcome: 'busy' });
  assert.deepEqual(reloaded.sent, [
    { v: 1, type: 'dphone.call.ended', interactionId: 'int-1', outcome: 'busy' },
  ]);
});

test('server answers a hostOrigin that does not match the locked origin → the server result is not sent to the host', async () => {
  const r = runtime({
    respond: () =>
      Response.json({
        status: 'result',
        hostOrigin: 'https://other.example.test',
        message: {
          v: 1,
          type: 'dphone.call.result',
          requestId: 'h1',
          status: 'blocked',
          blocked: true,
        },
      }),
  });
  r.rt.setLease('lease-1');
  r.rt.prefillFromHost(call('h1'));
  await r.rt.dial();
  const last = r.sent.at(-1)!;
  assert.equal(last.type === 'dphone.call.result' && last.reasonCode, 'SERVER_UNAVAILABLE');
});

test('screen-pop: off = no server request; on = send the server payload only when hostOrigin matches', async () => {
  const off = runtime({ screenPopLevel: 'off' });
  off.rt.setLease('lease-1');
  off.rt.onCallEvent({ type: 'offered', interaction: { ...interaction, state: 'ASSIGNED' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(off.requests.length, 0);

  const payload = {
    v: 1,
    type: 'dphone.screenpop',
    requestId: 'gen-1',
    level: 'ids',
    interactionId: 'int-1',
    policyVersion: 'p',
    decisionId: 'd',
  };
  let origin = HOST;
  const on = runtime({
    respond: () => Response.json({ status: 'sent', hostOrigin: origin, message: payload }),
  });
  on.rt.setLease('lease-1');
  on.rt.onCallEvent({ type: 'offered', interaction: { ...interaction, state: 'ASSIGNED' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(on.sent, [payload]);
  assert.equal(new Headers(on.requests[0]!.init.headers).get('x-work-session-lease-id'), 'lease-1');

  origin = 'https://other.example.test';
  on.rt.onCallEvent({ type: 'answered', interaction: { ...interaction, state: 'ACTIVE' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(on.sent.length, 1);
});

test('wrap-up finished → activity is queued with no number/audio/transcript/note', () => {
  const r = runtime();
  r.rt.onCallEvent({ type: 'wrapup.completed', interaction, disposition: 'CUSTOMER_ASSISTED' });
  assert.deepEqual(r.activities, [
    {
      v: 1,
      type: 'dphone.activity',
      requestId: 'gen-1',
      interactionId: 'int-1',
      direction: 'INBOUND',
      startedAt: '2026-09-28T10:00:00.000Z',
      endedAt: '2026-09-28T10:03:05.000Z',
      durationSeconds: 185,
      disposition: 'CUSTOMER_ASSISTED',
      queue: { id: 'q-1', name: 'Customer service' },
    },
  ]);
  assert.equal(JSON.stringify(r.activities).includes('0812345678'), false);
});

test('a call arrives before the lease is obtained → request screen-pop as soon as the lease is obtained', async () => {
  const r = runtime({ respond: () => Response.json({ status: 'off' }) });
  r.rt.onCallEvent({ type: 'offered', interaction: { ...interaction, state: 'ASSIGNED' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.requests.length, 0);
  r.rt.setLease('lease-late');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.requests.length, 1);
  assert.equal(
    new Headers(r.requests[0]!.init.headers).get('x-work-session-lease-id'),
    'lease-late',
  );
});
