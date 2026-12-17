import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConfigHistoryApiError,
  createConfigHistoryApi,
  type HistoryItem,
  type HistoryPage,
} from './config-history/api.js';
import { collectForExport, dayWindow, toCsv } from './config-history/model.js';

const item = (id: number): HistoryItem => ({
  id: `queue:${id}`,
  at: '2026-12-18T00:00:00.000000Z',
  module: 'routing',
  action: 'updated',
  actor: { id: null, name: null },
  object: { type: 'queue', id: null, name: null },
  changes: [],
  reason: null,
});

test('the last day of the filter is included, and an inverted range is refused', () => {
  assert.deepEqual(dayWindow('', ''), {});
  const oneDay = dayWindow('2026-12-18', '2026-12-18')!;
  assert.equal(+new Date(oneDay.to!) - +new Date(oneDay.from!), 86_400_000);
  assert.equal(dayWindow('2026-12-19', '2026-12-18'), null);
  // into the next month
  assert.equal(new Date(dayWindow('', '2026-12-31')!.to!).getMonth(), 0);
});

test('the export reads every page with the same filter and says when it stopped early', async () => {
  const asked: unknown[] = [];
  const pages: Record<string, HistoryPage> = {
    first: { items: [item(1), item(2)], nextCursor: 'b' },
    b: { items: [item(3), item(4)], nextCursor: 'c' },
    c: { items: [item(5)], nextCursor: null },
  };
  const api = async (query: { cursor?: string }) => {
    asked.push(query);
    return pages[query.cursor ?? 'first']!;
  };
  const all = await collectForExport(api, { module: 'routing' });
  assert.deepEqual(
    all.items.map(({ id }) => id),
    ['queue:1', 'queue:2', 'queue:3', 'queue:4', 'queue:5'],
  );
  assert.equal(all.truncated, false);
  assert.deepEqual(asked, [
    { module: 'routing', limit: 200 },
    { module: 'routing', limit: 200, cursor: 'b' },
    { module: 'routing', limit: 200, cursor: 'c' },
  ]);
  const some = await collectForExport(api, {}, undefined, 3);
  assert.equal(some.items.length, 3);
  assert.equal(some.truncated, true);
  const exact = await collectForExport(api, {}, undefined, 5);
  assert.equal(exact.truncated, false);
});

test('a cell cannot run as a formula and quotes stay inside it', () => {
  assert.equal(
    toCsv([['=1+1', ' @x', 'say "hi", ok', '-2', 'plain']]),
    '\uFEFF"\'=1+1","\' @x","say ""hi"", ok","\'-2","plain"\r\n',
  );
});

test('the client sends only what is set and keeps the status of a failure', async () => {
  const urls: string[] = [];
  const api = createConfigHistoryApi({
    baseUrl: 'https://api.test/',
    accessToken: () => 'token',
    fetch: (async (url: string) => {
      urls.push(url);
      return new Response('{}', { status: 403 });
    }) as typeof fetch,
  });
  await assert.rejects(
    api({ module: 'routing', from: undefined }),
    (error) => error instanceof ConfigHistoryApiError && error.status === 403,
  );
  assert.deepEqual(urls, ['https://api.test/api/v1/config-history?module=routing']);
  await assert.rejects(
    createConfigHistoryApi({ baseUrl: '', accessToken: () => undefined })({}),
    (error) => error instanceof ConfigHistoryApiError && error.status === 401,
  );
});
