import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatSettingsApi } from './customer-channels/api.js';
import { cachedIcons } from './customer-channels/http.js';
import {
  afterRemove,
  capacityValue,
  checkIconFile,
  iconServerError,
  nameError,
  sortChannels,
} from './customer-channels/model.js';
import { readRoute, routeUrl } from './customer-channels/route.js';

const ID = '0b1e2c3d-0000-4000-8000-000000000001';

test('the name is required, trimmed and at most 60 characters', () => {
  assert.equal(nameError('   '), 'identity.nameRequired');
  assert.equal(nameError('x'.repeat(61)), 'identity.nameTooLong');
  assert.equal(nameError(` ${'x'.repeat(60)} `), undefined);
});

test('a name with control characters is invalid, not too long', () => {
  assert.equal(nameError('a\nb'), 'identity.nameInvalid');
  assert.equal(nameError('a\u0007b'), 'identity.nameInvalid');
  assert.equal(nameError('a\u2028b'), 'identity.nameInvalid');
  assert.equal(nameError('a\uD800b'), 'identity.nameInvalid');
  assert.equal(nameError(`${'x'.repeat(61)}\n`.trim()), 'identity.nameTooLong');
  assert.equal(nameError('Café 🙂 ร้านค้า'), undefined); // allow-thai: a Thai channel name is valid
});

test('an icon is read once per id and version, and a failed read is asked again', async () => {
  let reads = 0;
  let fail = true;
  const read = cachedIcons(async () => {
    reads++;
    if (fail) throw new Error('offline');
    return new Blob(['x']);
  });
  await assert.rejects(read(ID, 'v1'));
  fail = false;
  const first = await read(ID, 'v1');
  assert.equal(await read(ID, 'v1'), first);
  assert.equal(reads, 2);
  await read(ID, 'v2');
  assert.equal(reads, 3);
  // without a version nothing is kept
  await read(ID, null);
  await read(ID, null);
  assert.equal(reads, 5);
});

test('an icon file is checked for type and size before it is staged', () => {
  assert.deepEqual(checkIconFile({ type: 'image/png', size: 65536 }), { ok: true });
  assert.deepEqual(checkIconFile({ type: 'image/gif', size: 10 }), {
    ok: false,
    messageKey: 'identity.iconType',
  });
  assert.deepEqual(checkIconFile({ type: 'image/webp', size: 65537 }), {
    ok: false,
    messageKey: 'identity.iconSize',
    size: 65,
  });
});

test('server icon rejections map to the message under the icon field', () => {
  assert.equal(iconServerError(413, 'ICON_TOO_LARGE'), 'identity.iconSize');
  assert.equal(iconServerError(415, 'ICON_TYPE_REJECTED'), 'identity.iconRejected');
  assert.equal(iconServerError(422, 'ICON_DIMENSIONS_REJECTED'), 'identity.iconDimensions');
  assert.equal(iconServerError(500, undefined), undefined);
});

test('removing an icon ends with no icon: saved images are deleted, staged ones dropped', () => {
  const staged = { kind: 'staged', file: new File(['x'], 'a.png', { type: 'image/png' }) } as const;
  assert.deepEqual(afterRemove({ kind: 'keep' }, true), { kind: 'remove' });
  assert.deepEqual(afterRemove(staged, true), { kind: 'remove' });
  assert.deepEqual(afterRemove(staged, false), { kind: 'keep' });
  assert.deepEqual(afterRemove({ kind: 'remove' }, true), { kind: 'keep' });
});

test('the chat cap is a whole number from 1 to 10', () => {
  assert.equal(capacityValue(' 3 '), 3);
  assert.equal(capacityValue('10'), 10);
  for (const bad of ['', '0', '11', '2.5', 'x']) assert.equal(capacityValue(bad), undefined);
});

test('channels sort by registry order, then by name in the current language', () => {
  const rows = [
    { type: 'line', displayName: 'b' },
    { type: 'webchat', displayName: 'z' },
    { type: 'webchat', displayName: 'a' },
    { type: 'line', displayName: 'a' },
  ];
  assert.deepEqual(
    sortChannels(rows, ['webchat', 'line'], 'en').map((row) => `${row.type}:${row.displayName}`),
    ['webchat:a', 'webchat:z', 'line:a', 'line:b'],
  );
});

test('the route lives in the query and unknown types or ids fall back to the list', () => {
  const known = ['webchat', 'line'];
  const at = (query: string) => new URL(`https://c.test/?tenant=demo&${query}`);
  assert.deepEqual(readRoute(at('view=customer-channels'), known), { kind: 'list' });
  assert.deepEqual(readRoute(at(`view=customer-channels&type=line&id=${ID}`), known), {
    kind: 'detail',
    type: 'line',
    id: ID,
  });
  assert.deepEqual(readRoute(at('view=customer-channels&type=webchat&new=1'), known), {
    kind: 'new',
    type: 'webchat',
  });
  assert.deepEqual(readRoute(at(`view=customer-channels&type=email&id=${ID}`), known), {
    kind: 'list',
  });
  assert.deepEqual(readRoute(at('view=customer-channels&type=line&id=not-a-uuid'), known), {
    kind: 'list',
  });
  assert.deepEqual(readRoute(at('view=webchat-settings'), known), { kind: 'list' });
  const next = routeUrl(at(`view=customer-channels&type=line&id=${ID}`), { kind: 'list' });
  assert.equal(next.search, '?tenant=demo&view=customer-channels');
});

test('the chat settings client reads and saves with the bearer token', async () => {
  const seen: { method?: string; body?: string }[] = [];
  const body = {
    tenantId: 't',
    canEdit: true,
    settings: { revision: 2, maxChatsPerAgent: 4 },
    lastSaved: null,
  };
  const api = createChatSettingsApi({
    baseUrl: 'https://api.test',
    accessToken: () => 'tok',
    fetch: (async (_url: unknown, init: RequestInit) => {
      seen.push({ method: init.method, body: init.body as string | undefined });
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal((await api.get()).settings.maxChatsPerAgent, 4);
  await api.save({ expectedRevision: 2, maxChatsPerAgent: 5 });
  assert.equal(seen[1]!.method, 'PUT');
  assert.deepEqual(JSON.parse(seen[1]!.body!), { expectedRevision: 2, maxChatsPerAgent: 5 });
});
