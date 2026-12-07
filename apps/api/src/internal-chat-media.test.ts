import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { canPreviewChatFile, chatFileType, scanChatFile } from './internal-chat-media.js';
import { chatScanRetryDelay } from './internal-chat-retention.js';

test('chat attachments accept supported document bytes and reject renamed or invalid files', () => {
  assert.equal(chatFileType('notes.txt', Buffer.from('First line\nSecond line')), 'text/plain');
  assert.equal(chatFileType('report.pdf', Buffer.from('%PDF-1.7\n%%EOF\n')), 'application/pdf');
  assert.equal(chatFileType('report.pdf', Buffer.from('First line')), undefined);
  assert.equal(chatFileType('notes.txt', Buffer.from([0xff])), undefined);
  assert.equal(chatFileType('notes.zip', Buffer.from('First line')), undefined);
});

test('only types a browser shows safely on its own can be previewed', () => {
  for (const type of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
    assert.equal(canPreviewChatFile(type), true);
  for (const type of ['image/heic', 'image/svg+xml', 'text/html', 'text/plain', ''])
    assert.equal(canPreviewChatFile(type), false);
});

test('scanner streams the original bytes and requires a definite verdict', async () => {
  const body = Buffer.from('Scanner protocol fixture');
  const responses = ['stream: OK\0', 'stream: fixture FOUND\0', 'stream: scan failed ERROR\0'];
  const command = Buffer.from('zINSTREAM\0');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  const wire = Buffer.concat([command, size, body, Buffer.alloc(4)]);
  const server = createServer((socket) => {
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < wire.length) return;
      assert.deepEqual(received, wire);
      socket.end(responses.shift() ?? '');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const scan = () => scanChatFile('127.0.0.1', address.port, body);
  try {
    assert.equal(await scan(), 'READY');
    assert.equal(await scan(), 'REJECTED');
    await assert.rejects(scan, /scanner failed/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a file the scanner could not answer for is tried again with a capped backoff', () => {
  assert.equal(chatScanRetryDelay(0), 5_000);
  assert.equal(chatScanRetryDelay(3), 40_000);
  assert.equal(chatScanRetryDelay(6), 300_000);
  assert.equal(chatScanRetryDelay(500), 300_000);
});
