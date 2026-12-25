import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackgroundTimers, installBackgroundTimers } from './background-timers.js';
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
    onerror: null as ((event: ErrorEvent) => unknown) | null,
  };
  installBackgroundTimers(() => port, timers);
  const fire = (id: unknown) => port.onmessage?.({ data: id } as MessageEvent<number>);
  return { native, sent, timers, fire, fail: () => port.onerror?.({} as ErrorEvent) };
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

test('a worker that breaks or cannot start leaves the timers of the page running', () => {
  const { native, sent, timers, fail } = page();
  const beat = timers.setInterval(() => undefined, 15_000);
  fail();
  assert.deepEqual(native, ['setInterval']);
  timers.setTimeout(() => undefined, 5_000);
  timers.clearInterval(beat);
  assert.deepEqual(native, ['setInterval', 'setTimeout', 'clearInterval']);
  assert.equal(sent.length, 1);

  const untouched = { setTimeout: () => 1 } as unknown as typeof globalThis;
  const before = untouched.setTimeout;
  installBackgroundTimers(() => {
    throw new Error('no worker');
  }, untouched);
  assert.equal(untouched.setTimeout, before);
});

test('#1333 timers made for one client leave the timers of the page alone', () => {
  const native: string[] = [];
  const page = {
    setTimeout: () => native.push('setTimeout'),
    setInterval: () => native.push('setInterval'),
    clearTimeout: () => void native.push('clearTimeout'),
    clearInterval: () => void native.push('clearInterval'),
  } as unknown as typeof globalThis;
  const before = { ...page };
  const sent: TimerRequest[] = [];
  const port = {
    postMessage: (request: TimerRequest) => void sent.push(request),
    onmessage: null as ((event: MessageEvent<number>) => void) | null,
    onerror: null as ((event: ErrorEvent) => unknown) | null,
  };
  const timers = createBackgroundTimers(() => port, page)!;
  const ran: string[] = [];
  const beat = timers.setInterval(() => ran.push('beat'), 20_000);
  port.onmessage?.({ data: beat } as unknown as MessageEvent<number>);
  assert.deepEqual(ran, ['beat']);
  assert.deepEqual(sent, [{ id: beat, delay: 20_000, repeat: true }]);
  assert.deepEqual(native, []);
  assert.equal(page.setInterval, before.setInterval);
  assert.equal(page.setTimeout, before.setTimeout);
  assert.equal(
    createBackgroundTimers(() => {
      throw new Error('no worker');
    }, page),
    undefined,
  );
});

test('#1340 clearing a timer that already ran or was cleared never reaches the browser, with or without the worker', () => {
  for (const broken of [false, true]) {
    const { native, timers, fire, fail } = page();
    if (broken) fail();
    const reconnect = timers.setTimeout(() => undefined, 5_000);
    const beat = timers.setInterval(() => undefined, 20_000);
    fire(reconnect);
    if (broken) timers.clearTimeout(reconnect);
    timers.clearInterval(beat);
    native.length = 0;
    // the browser would read the handle as 32 bits and stop a timer that is not this one
    timers.clearTimeout(reconnect);
    timers.clearInterval(beat);
    assert.deepEqual(native, [], broken ? 'page timers' : 'worker');
  }
});
