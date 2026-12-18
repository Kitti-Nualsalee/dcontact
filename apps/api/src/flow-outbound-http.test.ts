import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import {
  isInternalAddress,
  sendOutbound,
  signature,
  verifySignature,
} from './flow-outbound-http.js';

let server: Server;
let base = '';
const seen: { method?: string; body: string; signature?: string }[] = [];

before(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      seen.push({
        method: request.method,
        body,
        signature: request.headers['x-dcontact-signature'] as string | undefined,
      });
      if (request.url === '/slow') return setTimeout(() => response.end('{}'), 500);
      if (request.url === '/big') return response.end('x'.repeat(5000));
      if (request.url === '/redirect') {
        response.writeHead(302, { location: 'http://169.254.169.254/' });
        return response.end();
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const open = { allowPrivate: true, maxBytes: 1024 };
const closed = { allowPrivate: false, maxBytes: 1024 };

test('internal addresses are recognised, mapped IPv4 included', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    '0.0.0.0',
    '::7f00:1',
    '2002:7f00:1::1',
    '2001:0:4136:e378::1',
    'fec0::1',
  ])
    assert.equal(isInternalAddress(address), true, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])
    assert.equal(isInternalAddress(address), false, address);
});

test('posts the body with its signature and reads the answer', async () => {
  const body = JSON.stringify({ hello: 'world' });
  const result = await sendOutbound(
    {
      url: `${base}/bot`,
      method: 'POST',
      body,
      headers: {
        'x-dcontact-signature': signature('s3cret', 1700000000, {
          method: 'post',
          url: `${base}/bot?x=1`,
          body,
        }),
      },
      timeoutMs: 2000,
    },
    open,
  );
  assert.deepEqual(result, { kind: 'response', status: 200, body: '{"ok":true}' });
  const last = seen.at(-1)!;
  assert.equal(last.method, 'POST');
  assert.equal(last.body, body);
  const expected = createHmac('sha256', 's3cret')
    .update(`1700000000.POST./bot?x=1.${body}`)
    .digest('hex');
  assert.equal(last.signature, `t=1700000000,v1=${expected}`);
});

test('refuses plain http and internal addresses unless the deployment allows them', async () => {
  assert.deepEqual(
    await sendOutbound({ url: `${base}/bot`, method: 'GET', timeoutMs: 1000 }, closed),
    {
      kind: 'error',
      code: 'INVALID_URL',
    },
  );
  assert.deepEqual(
    await sendOutbound({ url: 'https://127.0.0.1/', method: 'GET', timeoutMs: 1000 }, closed),
    { kind: 'error', code: 'BLOCKED_ADDRESS' },
  );
  assert.deepEqual(
    await sendOutbound({ url: 'https://localhost/', method: 'GET', timeoutMs: 1000 }, closed),
    { kind: 'error', code: 'BLOCKED_ADDRESS' },
  );
  assert.deepEqual(
    await sendOutbound(
      { url: 'https://user:pw@example.com/', method: 'GET', timeoutMs: 1000 },
      closed,
    ),
    { kind: 'error', code: 'INVALID_URL' },
  );
});

test('a slow answer times out, a large one is cut and a redirect is not followed', async () => {
  assert.deepEqual(
    await sendOutbound({ url: `${base}/slow`, method: 'GET', timeoutMs: 100 }, open),
    {
      kind: 'error',
      code: 'TIMEOUT',
    },
  );
  assert.deepEqual(
    await sendOutbound({ url: `${base}/big`, method: 'GET', timeoutMs: 1000 }, open),
    {
      kind: 'error',
      code: 'TOO_LARGE',
    },
  );
  const redirect = await sendOutbound(
    { url: `${base}/redirect`, method: 'GET', timeoutMs: 1000 },
    open,
  );
  assert.equal(redirect.kind === 'response' && redirect.status, 302);
});

test('a signature is checked over method, path and body, within five minutes', () => {
  const request = { method: 'POST', url: 'https://api.test/api/v1/flow-callbacks/a/b', body: '{}' };
  const header = signature('k', 1_700_000_000, request);
  assert.equal(verifySignature('k', header, request, 1_700_000_100), true);
  assert.equal(verifySignature('k', header, request, 1_700_000_400), false, 'too old');
  assert.equal(verifySignature('x', header, request, 1_700_000_000), false, 'other secret');
  assert.equal(
    verifySignature('k', header, { ...request, url: 'https://api.test/other' }, 1_700_000_000),
    false,
    'other path',
  );
  assert.equal(verifySignature('k', header, { ...request, body: '{ }' }, 1_700_000_000), false);
  assert.equal(verifySignature('k', undefined, request, 1_700_000_000), false);
  assert.equal(verifySignature('k', 't=1,v1=zz', request, 1), false);
});
