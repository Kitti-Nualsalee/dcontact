import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentSnapshot, ChatWrapup } from '../../../../packages/agent-work/src/agent-api';
import { WorkReader } from './work-reader';

const chat: ChatWrapup = { id: 'c1', channel: 'WEBCHAT', label: 'AB12', queue: null };
const snap = (
  webchat: boolean,
  interaction: AgentSnapshot['interaction'] = null,
): AgentSnapshot => ({
  state: 'AVAILABLE',
  reasonCode: null,
  systemReason: null,
  interaction,
  features: { callbacks: false, preview: false, webchat },
});
const voice = { id: 'v1', state: 'ACTIVE' } as unknown as NonNullable<AgentSnapshot['interaction']>;
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};

function setup(source: {
  snapshot: () => Promise<AgentSnapshot>;
  chatWrapups: () => Promise<ChatWrapup[]>;
}) {
  const seen = { snapshots: [] as AgentSnapshot[], chats: [] as ChatWrapup[][] };
  const reader = new WorkReader(() => source, {
    snapshot: (next) => seen.snapshots.push(next),
    chats: (next) => seen.chats.push(next),
  });
  return { reader, seen };
}

test('a slow read is not superseded by the next tick: ticks during a read become one repeat', async () => {
  let snapshotCalls = 0;
  const slow = gate();
  const { reader, seen } = setup({
    snapshot: async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) await slow.promise;
      return snap(true);
    },
    chatWrapups: async () => [chat],
  });
  const first = reader.read();
  void reader.read(true);
  void reader.read(true);
  void reader.read(true);
  assert.equal(snapshotCalls, 1, 'no second request while one is in flight');
  slow.release();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(snapshotCalls, 2, 'one repeat, not three');
  assert.deepEqual(seen.chats[0], [chat], 'the slow read still applied its result');
});

test('the snapshot is applied before the chat list answers', async () => {
  const slowChats = gate();
  const { reader, seen } = setup({
    snapshot: async () => snap(true),
    chatWrapups: async () => {
      await slowChats.promise;
      return [chat];
    },
  });
  const reading = reader.read();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.snapshots.length, 1);
  assert.equal(seen.chats.length, 0);
  slowChats.release();
  await reading;
  assert.deepEqual(seen.chats, [[chat]]);
});

test('the fast round skips the chat list while voice work is in hand, and reads it otherwise', async () => {
  let chatCalls = 0;
  let next = snap(true, voice);
  const { reader } = setup({
    snapshot: async () => next,
    chatWrapups: async () => {
      chatCalls += 1;
      return [];
    },
  });
  await reader.read(true);
  assert.equal(chatCalls, 0);
  next = snap(true, null);
  await reader.read(true);
  assert.equal(chatCalls, 1);
  next = snap(true, voice);
  await reader.read(false);
  assert.equal(chatCalls, 2, 'a full read always takes the chats');
});

test('answers of a read started before reset are dropped', async () => {
  const slow = gate();
  const { reader, seen } = setup({
    snapshot: async () => {
      await slow.promise;
      return snap(false);
    },
    chatWrapups: async () => [],
  });
  const reading = reader.read();
  reader.reset();
  slow.release();
  await reading;
  assert.equal(seen.snapshots.length, 0);
});
