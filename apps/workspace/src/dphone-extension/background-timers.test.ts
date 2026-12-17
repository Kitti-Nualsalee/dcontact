import assert from 'node:assert/strict';
import test from 'node:test';
import { installBackgroundTimers } from './background-timers.js';
import type { TimerRequest } from './timer-worker.js';

function page() {
  const native: string[] = [];
  const sent: TimerRequest[] = [];
  const timers = {
    setTimeout: () => native.push('setTimeout'),
    setInterval: () => native.push('setInterval'),
    clearTimeout: () => void native.push('clearTimeout'),
    clearInterval: () => void native.push('clearInterval'),
  } as unknown as typeof globalThis;
  const port = {
    postMessage: (request: TimerRequest) => void sent.push(request),
    onmessage: null as ((event: MessageEvent<number>) => void) | null,
  };
  installBackgroundTimers(port, timers);
  const fire = (id: unknown) => port.onmessage?.({ data: id } as MessageEvent<number>);
  return { native, sent, timers, fire };
}

test('long timers run on the worker, once or until they are cleared', () => {
  const { native, sent, timers, fire } = page();
  const ran: string[] = [];
  const once = timers.setTimeout((name: string) => ran.push(name), 5_000, 'once');
  const beat = timers.setInterval(() => ran.push('beat'), 15_000);
  fire(once);
  fire(once);
  fire(beat);
  fire(beat);
  timers.clearInterval(beat);
  fire(beat);
  assert.deepEqual(ran, ['once', 'beat', 'beat']);
  assert.deepEqual(sent, [
    { id: once, delay: 5_000, repeat: false },
    { id: beat, delay: 15_000, repeat: true },
    { id: beat },
  ]);
  assert.deepEqual(native, []);
});

test('short timers and unknown handles stay with the browser', () => {
  const { native, sent, timers } = page();
  timers.setTimeout(() => undefined, 50);
  timers.setTimeout(() => undefined);
  timers.clearTimeout(7);
  timers.clearTimeout(undefined);
  assert.deepEqual(native, ['setTimeout', 'setTimeout', 'clearTimeout', 'clearTimeout']);
  assert.deepEqual(sent, []);
});
