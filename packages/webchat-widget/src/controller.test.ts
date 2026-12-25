import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ChatApiError,
  type ChatApi,
  type ChatMessage,
  type ServerState,
  type StoredSession,
} from './client.js';
import { ChatController, type ChatView } from './controller.js';

function harness(
  options: {
    staffed?: boolean;
    stored?: StoredSession | null;
    iconUpdatedAt?: unknown;
    /** how long a send takes on the network before the server stores it, by message text */
    sendDelay?: (text: string) => number;
  } = {},
) {
  let stored = options.stored ?? null;
  let ids = 0;
  const calls: string[] = [];
  const server: {
    state: ServerState;
    sendError?: ChatApiError;
    failText?: Map<string, ChatApiError>;
    bootstrapError?: boolean;
  } = {
    state: {
      status: 'NEW',
      endReason: null,
      staffed: true,
      messages: [],
      cursor: null,
      version: 'NEW:',
    },
  };
  let wake: (() => void) | undefined;
  const push = (patch: Partial<ServerState>) => {
    server.state = { ...server.state, ...patch };
    server.state.version = `${server.state.status}:${server.state.messages.length}`;
    wake?.();
  };
  const api: ChatApi = {
    async bootstrap() {
      calls.push('bootstrap');
      if (server.bootstrapError) throw new ChatApiError(404, 'WEBCHAT_DISABLED');
      return {
        tenantName: 'Demo Retail',
        greeting: { th: 'th', en: 'en' },
        ...('iconUpdatedAt' in options
          ? { iconUpdatedAt: options.iconUpdatedAt as string | null }
          : {}),
        idleTimeoutSec: 600,
        staffed: options.staffed ?? true,
      };
    },
    async startSession() {
      calls.push('startSession');
      // a slow network: a second message can be sent before the session exists
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { sessionId: 's1', token: 'secret' };
    },
    async state(_session, query) {
      calls.push(`state:${query.known ?? ''}`);
      if (query.known && query.known === server.state.version)
        await new Promise<void>((resolve) => {
          wake = resolve;
          query.signal?.addEventListener('abort', () => resolve());
        });
      return server.state;
    },
    async send(_session, input) {
      calls.push(`send:${input.text}${input.quickReplyId ? `#${input.quickReplyId}` : ''}`);
      const delay = options.sendDelay?.(input.text) ?? 0;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (server.sendError) throw server.sendError;
      const refused = server.failText?.get(input.text);
      if (refused) throw refused;
      const message: ChatMessage = {
        id: `m${server.state.messages.length + 1}`,
        at: new Date(Date.UTC(2026, 10, 27, 3, 0, server.state.messages.length)).toISOString(),
        from: 'visitor',
        text: input.text,
        clientId: input.clientMessageId,
      };
      push({ status: 'WAITING', messages: [...server.state.messages, message] });
      return message;
    },
    async end() {
      calls.push('end');
      push({ status: 'ENDED', endReason: 'CUSTOMER_ENDED' });
    },
  };
  const controller = new ChatController({
    api,
    store: { load: () => stored, save: (session) => void (stored = session) },
    origin: 'https://shop.test',
    locale: 'th',
    newId: () => `c${++ids}`,
    now: () => new Date(Date.UTC(2026, 10, 27, 3, 0, 0)),
    delay: async () => undefined,
  });
  const views: ChatView[] = [];
  controller.subscribe((view) => views.push(view));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return { controller, calls, server, push, views, settle, stored: () => stored };
}

test('the first message creates the session, shows once, and the chat follows the server', async () => {
  const h = harness();
  await h.controller.init();
  assert.equal(h.controller.current().phase, 'ready');
  assert.equal(h.calls.includes('startSession'), false, 'opening the widget creates nothing');

  await h.controller.send('  hello  ');
  await h.settle();
  assert.deepEqual(h.stored(), { sessionId: 's1', token: 'secret' });
  assert.equal(h.controller.current().phase, 'waiting');
  assert.deepEqual(
    h.controller.current().messages.map((message) => [message.id, message.text, message.pending]),
    [['m1', 'hello', undefined]],
  );

  h.push({
    status: 'ACTIVE',
    messages: [
      ...h.server.state.messages,
      { id: 'm2', at: '2026-11-27T03:00:05.000Z', from: 'system', event: 'AGENT_JOINED' },
      { id: 'm3', at: '2026-11-27T03:00:06.000Z', from: 'agent', text: 'hi' },
    ],
  });
  await h.settle();
  assert.equal(h.controller.current().phase, 'active');
  assert.deepEqual(
    h.controller.current().messages.map((message) => message.id),
    ['m1', 'm2', 'm3'],
  );

  await h.controller.end();
  await h.settle();
  assert.equal(h.controller.current().phase, 'ended');
  assert.equal(h.stored(), null, 'an ended chat is not resumed by the next page load');
  h.controller.dispose();
});

test('a refreshed page returns to its open chat, and an ended one starts fresh', async () => {
  const open = harness({ stored: { sessionId: 's1', token: 'secret' } });
  open.server.state = {
    ...open.server.state,
    status: 'ACTIVE',
    messages: [{ id: 'm1', at: '2026-11-27T03:00:00.000Z', from: 'visitor', text: 'hello' }],
    version: 'ACTIVE:1',
  };
  await open.controller.init();
  assert.equal(open.controller.current().phase, 'active');
  assert.equal(open.controller.current().messages.length, 1);
  open.controller.dispose();

  const ended = harness({ stored: { sessionId: 's1', token: 'secret' } });
  ended.server.state = { ...ended.server.state, status: 'ENDED', endReason: 'AGENT_ENDED' };
  await ended.controller.init();
  assert.equal(ended.controller.current().phase, 'ready');
  assert.equal(ended.stored(), null);
  ended.controller.dispose();
});

test('no Agent online: the composer is closed, and a first message refused for it is not kept', async () => {
  const offline = harness({ staffed: false });
  await offline.controller.init();
  assert.equal(offline.controller.current().phase, 'offline');
  await offline.controller.send('hello');
  assert.equal(offline.calls.includes('send:hello'), false);
  offline.controller.dispose();

  const raced = harness();
  await raced.controller.init();
  raced.server.sendError = new ChatApiError(409, 'NO_AGENT_ONLINE');
  await raced.controller.send('hello');
  assert.equal(raced.controller.current().phase, 'offline');
  assert.deepEqual(raced.controller.current().messages, []);
  raced.controller.dispose();
});

test('a message that fails stays with a retry, and the retry sends the same id', async () => {
  const h = harness();
  await h.controller.init();
  h.server.sendError = new ChatApiError(429, 'RATE_LIMITED');
  await h.controller.send('hello');
  const [failed] = h.controller.current().messages;
  assert.equal(failed?.pending, 'failed');
  assert.equal(h.controller.current().notice, 'rate');
  h.server.sendError = undefined;
  await h.controller.retry(failed!.id);
  await h.settle();
  assert.deepEqual(
    h.controller.current().messages.map((message) => [message.clientId, message.pending]),
    [['c1', undefined]],
  );
  h.controller.dispose();
});

test('a widget that is off shows as unavailable', async () => {
  const h = harness();
  h.server.bootstrapError = true;
  await h.controller.init();
  assert.equal(h.controller.current().phase, 'unavailable');
  h.controller.dispose();
});

test('two messages sent before the session exists open a single chat', async () => {
  const h = harness();
  await h.controller.init();
  await Promise.all([h.controller.send('first'), h.controller.send('second')]);
  await h.settle();
  assert.equal(h.calls.filter((call) => call === 'startSession').length, 1);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:first', 'send:second'],
  );
  assert.deepEqual(
    h.controller.current().messages.map((message) => [message.text, message.pending]),
    [
      ['first', undefined],
      ['second', undefined],
    ],
  );
  h.controller.dispose();
});

test('messages sent back to back are stored in the order typed, even when the first is slower', async () => {
  // the first request takes longer on the network: sent together, the second would be stored first
  const h = harness({ sendDelay: (text) => (text === 'first' ? 8 : 0) });
  await h.controller.init();
  const first = h.controller.send('first');
  const second = h.controller.send('second');
  assert.deepEqual(
    h.controller.current().messages.map((message) => [message.text, message.pending]),
    [
      ['first', 'sending'],
      ['second', 'sending'],
    ],
    'both show at once while they wait their turn',
  );
  await Promise.all([first, second]);
  await h.settle();
  assert.deepEqual(
    h.server.state.messages.map((message) => message.text),
    ['first', 'second'],
  );
  assert.deepEqual(
    h.controller.current().messages.map((message) => [message.text, message.pending]),
    [
      ['first', undefined],
      ['second', undefined],
    ],
  );

  // once the chat is open the next pair keeps its order too
  const third = h.controller.send('first');
  const fourth = h.controller.send('fourth');
  await Promise.all([third, fourth]);
  assert.deepEqual(
    h.server.state.messages.map((message) => message.text),
    ['first', 'second', 'first', 'fourth'],
  );
  h.controller.dispose();
});

test('a message queued behind one that is refused is held back, not stored ahead of it', async () => {
  const h = harness({ sendDelay: (text) => (text === 'first' ? 5 : 0) });
  await h.controller.init();
  h.server.failText = new Map([['first', new ChatApiError(429, 'RATE_LIMITED')]]);
  await Promise.all([h.controller.send('first'), h.controller.send('second')]);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:first'],
    'the second never overtakes the first',
  );
  assert.deepEqual(
    h.controller.current().messages.map((message) => [message.text, message.pending]),
    [
      ['first', 'failed'],
      ['second', 'failed'],
    ],
  );

  // the queue drained: retries go out in the order pressed, and a new message is sent as usual
  h.server.failText = undefined;
  const [first, second] = h.controller.current().messages;
  await h.controller.retry(first!.id);
  await h.controller.retry(second!.id);
  await h.controller.send('third');
  assert.deepEqual(
    h.server.state.messages.map((message) => message.text),
    ['first', 'second', 'third'],
  );
  h.controller.dispose();
});

test('no Agent online for the first message drops the messages queued behind it unsent', async () => {
  const h = harness({ sendDelay: (text) => (text === 'first' ? 5 : 0) });
  await h.controller.init();
  h.server.sendError = new ChatApiError(409, 'NO_AGENT_ONLINE');
  await Promise.all([h.controller.send('first'), h.controller.send('second')]);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:first'],
  );
  assert.equal(h.controller.current().phase, 'offline');
  assert.deepEqual(h.controller.current().messages, []);
  h.controller.dispose();
});

test('a retry waits behind messages already queued', async () => {
  const h = harness({ sendDelay: (text) => (text === 'slow' ? 5 : 0) });
  await h.controller.init();
  h.server.failText = new Map([['first', new ChatApiError(503, 'REQUEST_FAILED')]]);
  await h.controller.send('first');
  h.server.failText = undefined;
  const [failed] = h.controller.current().messages;
  const slow = h.controller.send('slow');
  const retried = h.controller.retry(failed!.id);
  await Promise.all([slow, retried]);
  assert.deepEqual(
    h.server.state.messages.map((message) => message.text),
    ['slow', 'first'],
  );
  h.controller.dispose();
});

test('a retried flow choice sends its choice id again', async () => {
  const h = harness();
  await h.controller.init();
  h.server.sendError = new ChatApiError(503, 'REQUEST_FAILED');
  await h.controller.send('Billing', 'q1');
  h.server.sendError = undefined;
  const [failed] = h.controller.current().messages;
  await h.controller.retry(failed!.id);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:Billing#q1', 'send:Billing#q1'],
  );
  h.controller.dispose();
});

test('a restart while messages are queued does not send them into the new chat', async () => {
  const h = harness({ sendDelay: (text) => (text === 'first' ? 100 : 0) });
  await h.controller.init();
  const first = h.controller.send('first');
  const second = h.controller.send('second');
  // the first is on the network (past creating the session) when the visitor starts over
  for (let tries = 0; tries < 200 && !h.calls.includes('send:first'); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:first'],
  );
  await h.controller.restart();
  await Promise.all([first, second]);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:first'],
  );
  h.controller.dispose();
});

test('a message queued behind one that found the session invalid is not sent into the reset chat', async () => {
  const h = harness({ sendDelay: (text) => (text === 'first' ? 5 : 0) });
  await h.controller.init();
  h.server.failText = new Map([['first', new ChatApiError(401, 'SESSION_INVALID')]]);
  await Promise.all([h.controller.send('first'), h.controller.send('second')]);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('send:')),
    ['send:first'],
  );
  assert.equal(h.controller.current().phase, 'ready');
  assert.deepEqual(h.controller.current().messages, []);
  h.controller.dispose();
});

test('the icon version from the bootstrap reaches the view; none, or an older API without it, is null', async () => {
  const withIcon = harness({ iconUpdatedAt: '2026-12-06T09:00:00.000Z' });
  await withIcon.controller.init();
  assert.equal(withIcon.controller.current().iconUpdatedAt, '2026-12-06T09:00:00.000Z');

  for (const options of [{ iconUpdatedAt: null }, { iconUpdatedAt: 42 }, {}]) {
    const h = harness(options);
    await h.controller.init();
    assert.equal(h.controller.current().iconUpdatedAt, null);
  }
});

test('#1201 a chat in the flow is a conversation, and a tapped choice sends its id with its label', async () => {
  const h = harness();
  await h.controller.init();
  await h.controller.send('hi');
  await h.settle();
  h.push({
    status: 'BOT',
    messages: [
      ...h.server.state.messages,
      {
        id: 'b1',
        at: new Date(Date.UTC(2026, 10, 27, 3, 0, 30)).toISOString(),
        from: 'agent',
        bot: true,
        text: 'Pick one',
        quickReplies: [{ id: 'billing', label: 'Billing' }],
      },
    ],
  });
  await h.settle();
  assert.equal(h.controller.current().phase, 'active');
  assert.equal(h.controller.current().automated, true);
  await h.controller.send('Billing', 'billing');
  assert.ok(h.calls.includes('send:Billing#billing'));
  // handed to a queue: the visitor now waits for a person
  h.push({ status: 'WAITING' });
  await h.settle();
  assert.equal(h.controller.current().automated, false);
  h.controller.dispose();
});
