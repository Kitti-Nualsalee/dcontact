import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { CHAT_WRITE_TIMEOUT_MS, createChatApi } from './client.js';

test('a send with no answer fails after the write timeout instead of waiting forever', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (_url: URL, init: RequestInit) => {
    signal = init.signal ?? undefined;
    // a stalled network: no answer until the request is aborted
    return new Promise((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(new Error('aborted'))),
    );
  });
  const api = createChatApi('https://api.test/api/v1/webchat/', 't1', 'w1');
  const sent = api.send(
    { sessionId: 's1', token: 'secret' },
    { clientMessageId: 'c1', text: 'hi' },
  );
  assert.ok(signal, 'the request carries an abort signal');
  mock.timers.tick(CHAT_WRITE_TIMEOUT_MS - 1);
  assert.equal(signal.aborted, false);
  mock.timers.tick(1);
  await assert.rejects(sent, /aborted/);
});
