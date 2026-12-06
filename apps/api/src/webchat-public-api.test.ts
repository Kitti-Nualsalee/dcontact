import assert from 'node:assert/strict';
import test from 'node:test';
import { webchatFrameCsp } from './webchat-public-api.js';
import { normalizeWebchatOrigin } from './webchat-widget.js';
import { WebchatError } from './webchat-errors.js';

test('the chat frame may be embedded only by the allowed origins, the preview page by this origin, and otherwise by nobody', () => {
  const ancestors = (csp: string) => /frame-ancestors ([^;]+)/.exec(csp)?.[1];
  assert.equal(
    ancestors(webchatFrameCsp(['https://shop.example.co.th', 'https://www.example.co.th'])),
    'https://shop.example.co.th https://www.example.co.th',
  );
  assert.equal(ancestors(webchatFrameCsp('self')), "'self'");
  assert.equal(ancestors(webchatFrameCsp([])), "'none'");
  assert.match(webchatFrameCsp([]), /script-src 'self'/);
  assert.doesNotMatch(webchatFrameCsp([]), /unsafe/);
});

test('an allowed origin is one exact https host, so it can never widen or break the CSP', () => {
  assert.equal(normalizeWebchatOrigin('https://Shop.Example.co.th/'), 'https://shop.example.co.th');
  assert.equal(
    normalizeWebchatOrigin('https://shop.example.co.th:8443'),
    'https://shop.example.co.th:8443',
  );
  assert.equal(normalizeWebchatOrigin('http://localhost:8080'), 'http://localhost:8080');
  for (const origin of [
    'https://*.example.com',
    'https://a.com;sandbox',
    'https://a.com,b',
    'https://com',
    'http://shop.example.co.th',
    'https://shop.example.co.th/path',
    'https://user@shop.example.co.th',
    "https://shop.example.co.th'",
  ])
    assert.throws(() => normalizeWebchatOrigin(origin), WebchatError, origin);
});

test('polling chat state is limited per address, so made-up session ids cannot each reach the database', async () => {
  const { WebchatPublicController } = await import('./webchat-public-api.js');
  let reached = 0;
  const service = {
    sessionState: async () => {
      reached += 1;
      return { messages: [] };
    },
  };
  const controller = new WebchatPublicController(service as never, '/nonexistent');
  const tenantId = '2da57d31-e7fd-44c2-81bb-c364fab9abcb';
  const request = (address: string) =>
    ({ headers: { 'x-forwarded-for': address }, socket: {}, once: () => undefined }) as never;
  const response = { setHeader: () => undefined } as never;
  const sessionId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

  for (let index = 0; index < 600; index += 1)
    await controller.state(
      request('203.0.113.7'),
      response,
      tenantId,
      sessionId(index),
      undefined,
      undefined,
      undefined,
    );
  await assert.rejects(
    controller.state(
      request('203.0.113.7'),
      response,
      tenantId,
      sessionId(600),
      undefined,
      undefined,
      undefined,
    ),
    (error: unknown) => (error as { getStatus?: () => number }).getStatus?.() === 429,
  );
  assert.equal(reached, 600);

  await controller.state(
    request('203.0.113.8'),
    response,
    tenantId,
    sessionId(601),
    undefined,
    undefined,
    undefined,
  );
  assert.equal(reached, 601);
});

test('the public icon is served with the guards of an untrusted image, may be shown on another origin, and is rate limited', async () => {
  const { WebchatPublicController } = await import('./webchat-public-api.js');
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const updatedAt = new Date('2026-12-06T09:00:00.000Z');
  const asked: string[] = [];
  let bytesRead = 0;
  const service = {
    publicIcon: async (tenantId: string, widgetId: string, isCached: (at: Date) => boolean) => {
      asked.push(widgetId);
      if (widgetId.endsWith('1')) {
        if (isCached(updatedAt)) return { bytes: null, mime: 'image/png', updatedAt };
        bytesRead += 1;
        return { bytes: PNG, mime: 'image/png', updatedAt };
      }
      if (widgetId.endsWith('3')) throw new Error('database down');
      return null;
    },
  };
  const controller = new WebchatPublicController(service as never, '/nonexistent');
  const tenantId = '2da57d31-e7fd-44c2-81bb-c364fab9abcb';
  const widget = (last: number) => `00000000-0000-4000-8000-00000000000${last}`;
  const call = async (widgetId: string, address = '203.0.113.20', etag?: string) => {
    const result: { status?: number; headers: Record<string, string>; body?: Buffer } = {
      headers: {},
    };
    const response = {
      writeHead: (status: number, headers: Record<string, string> = {}) => {
        result.status = status;
        result.headers = Object.fromEntries(
          Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
        );
      },
      end: (body?: Buffer) => void (result.body = body),
    };
    const request = {
      headers: { 'x-forwarded-for': address, ...(etag ? { 'if-none-match': etag } : {}) },
      socket: {},
    };
    await controller.icon(request as never, response as never, tenantId, widgetId);
    return result;
  };

  const ok = await call(widget(1));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, PNG);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal(ok.headers['content-security-policy'], "default-src 'none'");
  assert.equal(ok.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.equal(ok.headers['cache-control'], 'public, max-age=300');
  assert.equal(ok.headers['content-length'], String(PNG.length));

  const cached = await call(widget(1), '203.0.113.20', ok.headers.etag);
  assert.equal(cached.status, 304);
  assert.equal(cached.body, undefined);
  // a weak tag or a list, as a proxy may send it, is still a match; the bytes are read only once
  assert.equal((await call(widget(1), '203.0.113.20', `"x", W/${ok.headers.etag}`)).status, 304);
  assert.equal(bytesRead, 1);

  // no icon, a failure and an id that is not a UUID all answer the same empty 404
  for (const id of [widget(2), widget(3), 'not-a-uuid']) {
    const missing = await call(id);
    assert.equal(missing.status, 404, id);
    assert.equal(missing.headers['cache-control'], 'no-store');
    assert.equal(missing.body, undefined);
  }
  assert.equal(asked.includes('not-a-uuid'), false, 'a bad id never reaches the database');

  // one address is limited; another is not held back by it
  const before = asked.length;
  let limited = 0;
  for (let index = 0; index < 125; index += 1)
    if ((await call(widget(2), '203.0.113.21')).status === 429) limited += 1;
  assert.equal(limited, 5);
  assert.equal(asked.length - before, 120);
  assert.equal((await call(widget(1), '203.0.113.22')).status, 200);
});

test('the preview page may show images from this origin (the icon on the chat button) and nothing else new', async () => {
  const { WebchatPublicController } = await import('./webchat-public-api.js');
  const service = { embedPolicy: async () => ({ allowedOrigins: [], tenantName: '' }) };
  const controller = new WebchatPublicController(service as never, '/nonexistent');
  let csp = '';
  const response = {
    writeHead: (_status: number, headers: Record<string, string>) =>
      void (csp = headers['content-security-policy'] ?? ''),
    end: () => undefined,
  };
  await controller.demo(
    { headers: {}, socket: { remoteAddress: '203.0.113.30' } } as never,
    response as never,
    '2da57d31-e7fd-44c2-81bb-c364fab9abcb',
    '00000000-0000-4000-8000-000000000001',
  );
  assert.match(csp, /img-src 'self'(;|$)/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
});
