import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentApiError,
  type DispositionChoices,
  type WrapupIntentV1,
  type WrapupResultV1,
} from '../agent-api.js';
import type { WebchatApi, WebchatChat, WebchatMessage } from './webchat-api.js';
import { WebchatStore, unreadOf, waitingSince } from './webchat-store.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 3, 0, seconds)).toISOString();

function chat(id: string, patch: Partial<WebchatChat> = {}): WebchatChat {
  return {
    interactionId: id,
    channel: 'WEBCHAT',
    state: 'ACTIVE',
    visitorLabel: id.toUpperCase(),
    origin: 'https://shop.test',
    queueName: 'Online Sales',
    queuedAt: at(0),
    offerExpiresAt: null,
    answeredAt: at(1),
    endedAt: null,
    endReason: null,
    visitorOnline: true,
    idleClosesAt: null,
    lastMessage: null,
    visitorMessageCount: 0,
    ...patch,
  };
}

function harness() {
  const server = {
    chats: [] as WebchatChat[],
    messages: new Map<string, WebchatMessage[]>(),
    fail: {} as {
      chats?: boolean;
      send?: AgentApiError | Error;
      accept?: AgentApiError;
      wrapup?: Error;
    },
    sent: [] as { commandId: string; text: string }[],
    deliveries: new Map<string, 'SENDING' | 'SENT' | 'FAILED'>(),
    deliveryCalls: 0,
    wrapups: [] as WrapupIntentV1[],
    /** the dispositions endpoint: null = flag off (404), an Error = the request fails */
    choices: null as DispositionChoices | Error | null,
    choiceLoads: 0,
  };
  let ids = 0;
  let visible = true;
  const say = (id: string, from: WebchatMessage['from'], text: string, seconds: number) => {
    const message: WebchatMessage = { id: `m${seconds}`, at: at(seconds), from, text };
    server.messages.set(id, [...(server.messages.get(id) ?? []), message]);
    server.chats = server.chats.map((entry) =>
      entry.interactionId === id
        ? {
            ...entry,
            lastMessage: message,
            visitorMessageCount: entry.visitorMessageCount + (from === 'visitor' ? 1 : 0),
          }
        : entry,
    );
  };
  const api: WebchatApi = {
    async chats() {
      if (server.fail.chats) throw new Error('offline');
      return { maxChatsPerAgent: 3, chats: server.chats };
    },
    async messages(id, after) {
      const all = server.messages.get(id) ?? [];
      const messages = after ? all.filter((message) => message.at > after) : all;
      return { messages, cursor: messages.at(-1)?.at ?? after ?? null };
    },
    async deliveries() {
      server.deliveryCalls += 1;
      return {
        deliveries: [...server.deliveries].map(([id, delivery]) => ({ id, delivery })),
      };
    },
    async accept(id) {
      if (server.fail.accept) throw server.fail.accept;
      server.chats = server.chats.map((entry) =>
        entry.interactionId === id ? { ...entry, state: 'ACTIVE' } : entry,
      );
    },
    async send(id, input) {
      server.sent.push(input);
      if (server.fail.send) throw server.fail.send;
      const message: WebchatMessage = {
        id: `s${server.sent.length}`,
        at: at(30 + server.sent.length),
        from: 'agent',
        text: input.text,
        clientId: input.commandId,
      };
      server.messages.set(id, [...(server.messages.get(id) ?? []), message]);
      return message;
    },
    async end(id) {
      server.chats = server.chats.map((entry) =>
        entry.interactionId === id
          ? { ...entry, state: 'WRAPUP', endReason: 'AGENT_ENDED' }
          : entry,
      );
    },
  };
  const store = new WebchatStore({
    api,
    submitWrapup: async (intent) => {
      server.wrapups.push(intent);
      if (server.fail.wrapup) throw server.fail.wrapup;
      server.chats = server.chats.filter((entry) => entry.interactionId !== intent.interactionId);
      return {
        interactionId: intent.interactionId,
        policyVersion: 1,
        state: 'COMPLETED',
        disposition: intent.disposition ?? 'CUSTOMER_ASSISTED',
        ...(intent.dispositionId ? { dispositionId: intent.dispositionId } : {}),
        note: intent.note,
        recordedAt: at(59),
        legacy: false,
      } satisfies WrapupResultV1;
    },
    loadDispositions: async () => {
      server.choiceLoads += 1;
      if (server.choices instanceof Error) throw server.choices;
      return server.choices;
    },
    newId: () => `c${++ids}`,
    now: () => new Date(at(20)),
    visible: () => visible,
  });
  return { store, server, say, setVisible: (value: boolean) => void (visible = value) };
}

test('rooms keep their arrival order, the first is selected, and only unseen rooms count as unread', async () => {
  const h = harness();
  h.server.chats = [chat('a'), chat('b')];
  h.say('a', 'visitor', 'hello', 2);
  await h.store.refresh();
  let state = h.store.snapshot();
  assert.deepEqual(
    state.rooms.map((room) => room.chat.interactionId),
    ['a', 'b'],
  );
  assert.equal(state.selectedId, 'a');
  assert.equal(unreadOf(state.rooms[0]!), 0, 'the room in view is read');

  h.say('b', 'visitor', 'anyone?', 5);
  h.say('b', 'visitor', 'hello?', 6);
  await h.store.refresh();
  state = h.store.snapshot();
  assert.deepEqual(
    state.rooms.map((room) => room.chat.interactionId),
    ['a', 'b'],
    'a new message does not reorder',
  );
  assert.equal(unreadOf(state.rooms[1]!), 2);
  assert.equal(waitingSince(state.rooms[1]!), at(6));
  assert.deepEqual(
    state.rooms[1]!.messages.map((message) => message.text),
    ['anyone?', 'hello?'],
  );

  h.store.select('b');
  assert.equal(unreadOf(h.store.snapshot().rooms[1]!), 0);
  // a message that arrives while the Agent is on another window stays unread
  h.setVisible(false);
  h.say('b', 'visitor', 'still there?', 7);
  await h.store.refresh();
  assert.equal(unreadOf(h.store.snapshot().rooms[1]!), 1);
});

test('a draft belongs to its room, and a sent message shows once whether the answer or the refresh comes first', async () => {
  const h = harness();
  h.server.chats = [chat('a'), chat('b')];
  await h.store.refresh();
  h.store.setDraft('a', 'for a');
  h.store.select('b');
  h.store.setDraft('b', '  for b  ');
  assert.equal(h.store.snapshot().rooms[0]!.draft, 'for a');

  await h.store.send('b');
  await h.store.refresh();
  const room = h.store.snapshot().rooms[1]!;
  assert.equal(room.draft, '');
  assert.deepEqual(
    room.messages.map((message) => [message.id, message.text, message.pending]),
    [['s1', 'for b', undefined]],
  );
  assert.equal(h.store.snapshot().rooms[0]!.draft, 'for a', 'the other draft is untouched');
});

test('a message that fails stays with its text; retry repeats the same command and delete removes it', async () => {
  const h = harness();
  h.server.chats = [chat('a')];
  await h.store.refresh();
  h.server.fail.send = new Error('network');
  h.store.setDraft('a', 'first');
  await h.store.send('a');
  h.store.setDraft('a', 'second');
  await h.store.send('a');
  const failed = h.store.snapshot().rooms[0]!.messages;
  assert.deepEqual(
    failed.map((message) => message.pending),
    ['failed', 'failed'],
  );

  h.server.fail.send = undefined;
  await h.store.retry('a', failed[0]!.id);
  h.store.discard('a', failed[1]!.id);
  assert.deepEqual(
    h.server.sent.map((entry) => entry.commandId),
    ['c1', 'c2', 'c1'],
  );
  assert.deepEqual(
    h.store.snapshot().rooms[0]!.messages.map((message) => [message.text, message.pending]),
    [['first', undefined]],
  );
});

test('accepting an offer opens its room; an offer that went elsewhere is reported once', async () => {
  const h = harness();
  h.server.chats = [chat('a', { state: 'ASSIGNED', answeredAt: null, offerExpiresAt: at(40) })];
  await h.store.refresh();
  assert.equal(h.store.snapshot().offers.length, 1);
  assert.equal(h.store.snapshot().selectedId, null);
  assert.equal(await h.store.accept('a'), true);
  assert.equal(h.store.snapshot().selectedId, 'a');
  assert.deepEqual(h.store.snapshot().missed, []);

  h.server.chats = [...h.server.chats, chat('b', { state: 'ASSIGNED', offerExpiresAt: at(50) })];
  await h.store.refresh();
  h.server.chats = h.server.chats.filter((entry) => entry.interactionId !== 'b');
  await h.store.refresh();
  assert.deepEqual(h.store.snapshot().missed, [
    { interactionId: 'b', channel: 'WEBCHAT', visitorLabel: 'B' },
  ]);
  h.store.dismissMissed('b');
  assert.deepEqual(h.store.snapshot().missed, []);

  h.server.chats = [...h.server.chats, chat('c', { state: 'ASSIGNED', offerExpiresAt: at(55) })];
  await h.store.refresh();
  h.server.fail.accept = new AgentApiError(409, 'OFFER_GONE');
  h.server.chats = h.server.chats.filter((entry) => entry.interactionId !== 'c');
  assert.equal(await h.store.accept('c'), false);
  await h.store.refresh();
  assert.equal(h.store.snapshot().notice, 'offerTaken');
  assert.deepEqual(h.store.snapshot().missed, [], 'the Agent already saw why it went away');
});

test('the outcome is saved once: a lost answer locks the form and retries the same command', async () => {
  const h = harness();
  h.server.chats = [chat('a'), chat('b')];
  await h.store.refresh();
  await h.store.end('a');
  assert.equal(h.store.snapshot().rooms[0]!.chat.state, 'WRAPUP');
  assert.equal(
    await h.store.submitWrapup('a'),
    null,
    'nothing is sent without an outcome and a note',
  );
  h.store.setWrapup('a', { disposition: 'CUSTOMER_ASSISTED', note: '  done  ' });

  h.server.fail.wrapup = new Error('network');
  assert.equal(await h.store.submitWrapup('a'), null);
  assert.equal(h.store.snapshot().rooms[0]!.wrapup.error, 'unknown');
  h.store.setWrapup('a', { note: 'changed' });
  assert.equal(
    h.store.snapshot().rooms[0]!.wrapup.note,
    '  done  ',
    'the form is locked while unknown',
  );
  // a refresh must not drop a room whose result is still unknown, even if the server no longer lists it
  h.server.chats = h.server.chats.filter((entry) => entry.interactionId !== 'a');
  await h.store.refresh();
  assert.equal(h.store.snapshot().rooms.length, 2);

  h.server.fail.wrapup = undefined;
  const saved = await h.store.submitWrapup('a');
  assert.equal(saved?.note, 'done');
  assert.deepEqual(
    h.server.wrapups.map((intent) => intent.commandId),
    ['c1', 'c1'],
  );
  const state = h.store.snapshot();
  assert.deepEqual(
    state.rooms.map((room) => room.chat.interactionId),
    ['b'],
  );
  assert.equal(state.selectedId, 'b', 'the next room comes into view');
  assert.deepEqual(
    state.closed.map((entry) => entry.interactionId),
    ['a'],
  );
});

test('a refused outcome can be corrected and sent as a new command', async () => {
  const h = harness();
  h.server.chats = [chat('a', { state: 'WRAPUP', endReason: 'CUSTOMER_ENDED' })];
  await h.store.refresh();
  h.store.setWrapup('a', { disposition: 'FOLLOW_UP_REQUIRED', note: 'call back' });
  h.server.fail.wrapup = new AgentApiError(409, 'WRAPUP_POLICY_MISMATCH');
  assert.equal(await h.store.submitWrapup('a'), null);
  assert.equal(h.store.snapshot().rooms[0]!.wrapup.error, 'failed');
  h.server.fail.wrapup = undefined;
  h.store.setWrapup('a', { note: 'call back tomorrow' });
  assert.ok(await h.store.submitWrapup('a'));
  assert.deepEqual(
    h.server.wrapups.map((intent) => intent.commandId),
    ['c1', 'c2'],
  );
});

test('a failed refresh marks the chats offline and keeps what is on screen', async () => {
  const h = harness();
  h.server.chats = [chat('a')];
  await h.store.refresh();
  h.store.setDraft('a', 'half typed');
  h.server.fail.chats = true;
  await h.store.refresh();
  assert.equal(h.store.snapshot().online, false);
  assert.equal(h.store.snapshot().rooms[0]!.draft, 'half typed');
  h.server.fail.chats = false;
  await h.store.refresh();
  assert.equal(h.store.snapshot().online, true);
});

test('a LINE chat keeps its channel, a null online state and non-text messages', async () => {
  const h = harness();
  h.server.chats = [
    chat('l', {
      channel: 'LINE',
      visitorLabel: 'Somchai',
      origin: 'Demo Shop',
      visitorOnline: null,
    }),
  ];
  h.server.messages.set('l', [{ id: 'm1', at: at(2), from: 'visitor', other: 'sticker' }]);
  h.server.chats[0]!.lastMessage = h.server.messages.get('l')![0]!;
  h.server.chats[0]!.visitorMessageCount = 1;
  await h.store.refresh();
  const room = h.store.snapshot().rooms[0]!;
  assert.equal(room.chat.channel, 'LINE');
  assert.equal(room.chat.visitorOnline, null);
  assert.equal(room.chat.origin, 'Demo Shop');
  assert.equal(room.messages[0]!.other, 'sticker');
  assert.equal(room.messages[0]!.text, undefined);
});

test('delivery of a LINE message is refreshed while one is sending: sent clears the flag, failed stays', async () => {
  const h = harness();
  h.server.chats = [chat('l', { channel: 'LINE', visitorOnline: null })];
  h.server.messages.set('l', [
    { id: 'a1', at: at(2), from: 'agent', text: 'one', delivery: 'SENDING' },
    { id: 'a2', at: at(3), from: 'agent', text: 'two', delivery: 'SENDING' },
    { id: 'a3', at: at(4), from: 'agent', text: 'three' },
  ]);
  await h.store.refresh();
  const delivery = () => h.store.snapshot().rooms[0]!.messages.map((message) => message.delivery);
  assert.deepEqual(delivery(), ['SENDING', 'SENDING', undefined]);
  assert.equal(h.server.deliveryCalls, 1);

  h.server.deliveries.set('a1', 'SENT');
  h.server.deliveries.set('a2', 'FAILED');
  await h.store.refresh();
  assert.deepEqual(delivery(), [undefined, 'FAILED', undefined]);

  // nothing is sending any more, so the next refresh does not ask again
  const calls = h.server.deliveryCalls;
  await h.store.refresh();
  assert.equal(h.server.deliveryCalls, calls);
});

test('delivery is not read for a web chat or when no message is sending', async () => {
  const h = harness();
  h.server.chats = [chat('w'), chat('l', { channel: 'LINE', visitorOnline: null })];
  h.server.messages.set('w', [
    { id: 'w1', at: at(2), from: 'agent', text: 'hi', delivery: 'SENDING' },
  ]);
  h.server.messages.set('l', [{ id: 'l1', at: at(2), from: 'agent', text: 'hi' }]);
  await h.store.refresh();
  await h.store.refresh();
  assert.equal(h.server.deliveryCalls, 0);
});

test('a channel icon is read once per version, a changed version is read again and a failure is not kept', async () => {
  const reads: (string | null | undefined)[] = [];
  let fail = true;
  const store = new WebchatStore({
    api: {
      channelIcon: async (_channel: string, _id: string, version?: string | null) => {
        reads.push(version);
        if (fail) throw new AgentApiError(503, 'REQUEST_FAILED');
        return new Blob([String(version)]);
      },
    } as unknown as WebchatApi,
    submitWrapup: async () => ({}) as WrapupResultV1,
    newId: () => 'id',
    now: () => new Date(),
  });
  await assert.rejects(store.channelIcon('WEBCHAT', 'w1', 'v1'));
  fail = false;
  const first = await store.channelIcon('WEBCHAT', 'w1', 'v1');
  assert.equal(await store.channelIcon('WEBCHAT', 'w1', 'v1'), first);
  assert.deepEqual(reads, ['v1', 'v1']);
  await store.channelIcon('WEBCHAT', 'w1', 'v2');
  await store.channelIcon('LINE', 'w1', 'v1');
  assert.deepEqual(reads, ['v1', 'v1', 'v2', 'v1']);
  // without an icon API there is nothing to read
  const bare = new WebchatStore({
    api: {} as unknown as WebchatApi,
    submitWrapup: async () => ({}) as WrapupResultV1,
    newId: () => 'id',
    now: () => new Date(),
  });
  assert.equal(await bare.channelIcon('WEBCHAT', 'w1', null), null);
});

const choiceSet = (patch: Partial<DispositionChoices> = {}): DispositionChoices => ({
  required: true,
  defaultDispositionId: null,
  dispositions: [
    {
      id: 'd1',
      code: 'SOLD',
      name: { th: 'TH', en: 'Sold' },
      category: 'Sales',
      outcomeKind: 'CUSTOMER_ASSISTED',
    },
    {
      id: 'd2',
      code: 'CALL_BACK',
      name: { th: 'TH', en: 'Call back' },
      category: 'Sales',
      outcomeKind: 'FOLLOW_UP_REQUIRED',
    },
  ],
  ...patch,
});

test('without a dispositions endpoint the two fixed outcomes and the old body apply', async () => {
  const h = harness();
  h.server.choices = null;
  h.server.chats = [chat('a', { state: 'WRAPUP', endReason: 'CUSTOMER_ENDED' })];
  await h.store.refresh();
  await h.store.loadChoices('a');
  assert.equal(h.store.snapshot().rooms[0]!.wrapup.choices?.status, 'legacy');
  h.store.setWrapup('a', { disposition: 'FOLLOW_UP_REQUIRED', note: 'x' });
  assert.ok(await h.store.submitWrapup('a'));
  assert.deepEqual(h.server.wrapups[0], {
    interactionId: 'a',
    disposition: 'FOLLOW_UP_REQUIRED',
    note: 'x',
    commandId: 'c1',
  });
});

test('a failed read is an error, not the fixed outcomes: nothing is saved until a retry loads the list', async () => {
  const h = harness();
  h.server.choices = new Error('offline');
  h.server.chats = [chat('a', { state: 'WRAPUP', endReason: 'CUSTOMER_ENDED' })];
  await h.store.refresh();
  await h.store.loadChoices('a');
  assert.equal(h.store.snapshot().rooms[0]!.wrapup.choices?.status, 'error');
  h.store.setWrapup('a', { disposition: 'FOLLOW_UP_REQUIRED', note: 'x' });
  assert.equal(await h.store.submitWrapup('a'), null);
  assert.equal(h.server.wrapups.length, 0);
  h.server.choices = choiceSet();
  await h.store.loadChoices('a', true);
  const wrapup = h.store.snapshot().rooms[0]!.wrapup;
  assert.equal(wrapup.choices?.status, 'ready');
  assert.equal(wrapup.note, 'x', 'the note is kept');
  h.store.setWrapup('a', { dispositionId: 'd1' });
  assert.ok(await h.store.submitWrapup('a'));
});

test('with choices the picked dispositionId is sent and never together with the kind', async () => {
  const h = harness();
  h.server.choices = choiceSet();
  h.server.chats = [chat('a', { state: 'WRAPUP', endReason: 'CUSTOMER_ENDED' })];
  await h.store.refresh();
  await h.store.loadChoices('a');
  await h.store.loadChoices('a');
  assert.equal(h.server.choiceLoads, 1, 'loaded once');
  h.store.setWrapup('a', { note: 'x' });
  assert.equal(await h.store.submitWrapup('a'), null, 'required and nothing picked');
  h.store.setWrapup('a', { dispositionId: 'd2' });
  assert.ok(await h.store.submitWrapup('a'));
  assert.deepEqual(h.server.wrapups[0], {
    interactionId: 'a',
    dispositionId: 'd2',
    note: 'x',
    commandId: 'c1',
  });
});

test('a default is sent as the default when optional, as its id when required', async () => {
  for (const required of [false, true]) {
    const h = harness();
    h.server.choices = choiceSet({ required, defaultDispositionId: 'd1' });
    h.server.chats = [chat('a', { state: 'WRAPUP', endReason: 'CUSTOMER_ENDED' })];
    await h.store.refresh();
    await h.store.loadChoices('a');
    h.store.setWrapup('a', { note: 'x' });
    assert.ok(await h.store.submitWrapup('a'));
    const intent = h.server.wrapups[0]!;
    assert.equal(intent.disposition, undefined);
    assert.equal(intent.dispositionId, required ? 'd1' : undefined);
  }
});

test('a disposition that is no longer offered clears the pick and reloads the list', async () => {
  const h = harness();
  h.server.choices = choiceSet();
  h.server.chats = [chat('a', { state: 'WRAPUP', endReason: 'CUSTOMER_ENDED' })];
  await h.store.refresh();
  await h.store.loadChoices('a');
  h.store.setWrapup('a', { dispositionId: 'd2', note: 'x' });
  h.server.fail.wrapup = new AgentApiError(422, 'DISPOSITION_NOT_OFFERED');
  h.server.choices = choiceSet({ dispositions: choiceSet().dispositions.slice(0, 1) });
  assert.equal(await h.store.submitWrapup('a'), null);
  await new Promise((resolve) => setImmediate(resolve));
  const wrapup = h.store.snapshot().rooms[0]!.wrapup;
  assert.equal(wrapup.error, 'notOffered');
  assert.equal(wrapup.dispositionId, undefined);
  assert.equal(wrapup.choices?.status === 'ready' && wrapup.choices.choices.dispositions.length, 1);
  assert.equal(wrapup.note, 'x', 'the note is kept');
  h.server.fail.wrapup = undefined;
  h.store.setWrapup('a', { dispositionId: 'd1' });
  assert.ok(await h.store.submitWrapup('a'));
  assert.deepEqual(
    h.server.wrapups.map((intent) => intent.commandId),
    ['c1', 'c2'],
  );
});
