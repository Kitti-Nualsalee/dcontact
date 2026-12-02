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
