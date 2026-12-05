import assert from 'node:assert/strict';
import test from 'node:test';
import { widgetIconUrl } from './icon.js';

const base = 'https://dc.example.com/api/v1/webchat/';
const tenant = '2da57d31-e7fd-44c2-81bb-c364fab9abcb';
const widget = '6f1c1c49-35a6-4b0f-9a49-3c1b8a5b8d10';

test('a widget with an icon gets a URL on the API origin that changes with the icon version', () => {
  const first = widgetIconUrl(base, tenant, widget, '2026-12-06T09:00:00.000Z');
  assert.equal(first, `${base}public/${tenant}/${widget}/icon?v=2026-12-06T09%3A00%3A00.000Z`);
  const next = widgetIconUrl(base, tenant, widget, '2026-12-06T10:00:00.000Z');
  assert.notEqual(first, next);
});

test('a widget without an icon, or an answer of the wrong shape, has no icon URL', () => {
  for (const version of [null, undefined, '', 42, {}])
    assert.equal(widgetIconUrl(base, tenant, widget, version), null);
});

test('ids cannot climb out of the icon path', () => {
  const url = new URL(widgetIconUrl(base, '../../x', 'a/b', 'v1')!);
  assert.equal(url.origin, 'https://dc.example.com');
  assert.ok(url.pathname.startsWith('/api/v1/webchat/public/'));
});
