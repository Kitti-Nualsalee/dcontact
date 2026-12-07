import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchMedia } from './media-watch.js';

function connection() {
  const listeners = new Set<() => void>();
  return {
    connectionState: 'connected',
    addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
    set(state: string) {
      this.connectionState = state;
      for (const fn of [...listeners]) fn();
    },
  };
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('failed media ends the call once', () => {
  const pc = connection();
  let dead = 0;
  watchMedia(pc, () => (dead += 1), 20);
  pc.set('failed');
  pc.set('failed');
  assert.equal(dead, 1);
});

test('a short interruption recovers; a long one ends the call', async () => {
  const pc = connection();
  let dead = 0;
  watchMedia(pc, () => (dead += 1), 40);
  pc.set('disconnected');
  await wait(10);
  pc.set('connected');
  await wait(60);
  assert.equal(dead, 0);
  pc.set('disconnected');
  await wait(60);
  assert.equal(dead, 1);
});

test('stopping the watch ignores later states', () => {
  const pc = connection();
  let dead = 0;
  watchMedia(pc, () => (dead += 1), 20)();
  pc.set('failed');
  assert.equal(dead, 0);
});
