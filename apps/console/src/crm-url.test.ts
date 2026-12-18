import assert from 'node:assert/strict';
import test from 'node:test';
import { createCrmUrlApi, CrmUrlApiError } from './crm-url/api.js';
import { previewCrmUrl } from './crm-url/model.js';

test('#1340 the preview renders sample values with the same rules as the API', () => {
  assert.deepEqual(previewCrmUrl('  '), { kind: 'empty' });
  assert.deepEqual(previewCrmUrl('http://crm.example.com/{phone}'), {
    kind: 'invalid',
    reason: 'NOT_HTTPS',
  });
  const preview = previewCrmUrl('https://crm.example.com/c?p={phone}&q={queue}');
  assert.equal(preview.kind, 'ok');
  if (preview.kind === 'ok') {
    assert.equal(preview.url, 'https://crm.example.com/c?p=%2B66812345678&q=Sales');
    assert.equal(preview.origin, 'https://crm.example.com');
    // the number is the only customer identifier here: a caller who hides it opens nothing
    assert.equal(preview.hiddenNumberOpens, false);
  }
  const withContact = previewCrmUrl('https://crm.example.com/c/{phone}/{contactId}');
  assert.ok(withContact.kind === 'ok' && withContact.hiddenNumberOpens);
});

test('#1340 the client sends the revision with the template and reports the API reason', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const api = createCrmUrlApi({
    baseUrl: 'https://api.example.com/',
    accessToken: () => 'token',
    fetch: (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return init.method === 'PUT'
        ? new Response(
            JSON.stringify({
              error: { code: 'VALIDATION_FAILED', field: 'urlTemplate', reason: 'NOT_HTTPS' },
            }),
            { status: 400 },
          )
        : new Response(JSON.stringify({ settings: { revision: 0 } }), { status: 200 });
    }) as typeof fetch,
  });
  await api.read();
  assert.equal(seen[0]?.url, 'https://api.example.com/api/v1/tenant/crm-url');
  await assert.rejects(
    api.save({ expectedRevision: 0, urlTemplate: 'x', openOn: 'ANSWERED' }),
    (error) =>
      error instanceof CrmUrlApiError &&
      error.field === 'urlTemplate' &&
      error.reason === 'NOT_HTTPS',
  );
  assert.equal(JSON.parse(String(seen[1]?.init.body)).expectedRevision, 0);
});
