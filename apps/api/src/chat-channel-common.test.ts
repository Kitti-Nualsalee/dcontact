import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  iconDimensions,
  iconHeaders,
  parseChannelName,
  readIconBody,
  sniffChannelIcon,
  validateChannelIcon,
} from './chat-channel-common.js';
import { jpegOf, pngOf, webpOf } from './chat-channel-fixtures.js';
import { WebchatError } from './webchat-errors.js';

const PNG = pngOf(16, 16);
const code = (expected: string) => (error: unknown) =>
  error instanceof WebchatError && error.code === expected;

test('a channel name is trimmed and limited to 60 characters without control characters', () => {
  assert.equal(parseChannelName('  Shop name '), 'Shop name');
  assert.equal(parseChannelName('x'.repeat(60)).length, 60);
  for (const bad of [
    '',
    '  ',
    'x'.repeat(61),
    'a\tb',
    'a\u0000b',
    `a${String.fromCharCode(0x2028)}b`,
    String.fromCharCode(0xd800),
    7,
    null,
  ])
    assert.throws(() => parseChannelName(bad), code('VALIDATION_FAILED'));
});

test('the image type comes from the first bytes and nothing else', () => {
  assert.equal(sniffChannelIcon(PNG), 'image/png');
  assert.equal(sniffChannelIcon(Buffer.from([0xff, 0xd8, 0xff, 0xdb])), 'image/jpeg');
  assert.equal(
    sniffChannelIcon(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])),
    'image/webp',
  );
  // a WAV is RIFF too
  assert.equal(
    sniffChannelIcon(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')])),
    null,
  );
  assert.equal(sniffChannelIcon(Buffer.from('GIF89a')), null);
  assert.equal(sniffChannelIcon(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(sniffChannelIcon(Buffer.alloc(2)), null);
});

test('an upload is refused when empty, oversize, not an image or labelled as something else', () => {
  assert.equal(validateChannelIcon(PNG, 'image/png; charset=binary').mime, 'image/png');
  assert.equal(validateChannelIcon(PNG, 'application/octet-stream').mime, 'image/png');
  assert.equal(validateChannelIcon(PNG).mime, 'image/png');
  assert.throws(() => validateChannelIcon(Buffer.alloc(0)), code('ICON_TYPE_REJECTED'));
  assert.throws(() => validateChannelIcon(PNG, 'image/jpeg'), code('ICON_TYPE_REJECTED'));
  assert.throws(() => validateChannelIcon(PNG, 'image/svg+xml'), code('ICON_TYPE_REJECTED'));
  assert.throws(
    () => validateChannelIcon(Buffer.concat([PNG, Buffer.alloc(65_536)])),
    code('ICON_TOO_LARGE'),
  );
  assert.equal(validateChannelIcon(pngOf(16, 16, 65_536 - PNG.length + 8)).bytes.length, 65_536);
});

test('the pixel size is read from each format and anything over 1024 or unreadable is refused', () => {
  assert.deepEqual(iconDimensions(pngOf(300, 200), 'image/png'), { width: 300, height: 200 });
  assert.deepEqual(iconDimensions(jpegOf(640, 480), 'image/jpeg'), { width: 640, height: 480 });
  for (const kind of ['VP8X', 'VP8L', 'VP8 '] as const)
    assert.deepEqual(
      iconDimensions(webpOf(kind, 321, 123), 'image/webp'),
      { width: 321, height: 123 },
      kind,
    );
  assert.equal(validateChannelIcon(pngOf(1024, 1024)).mime, 'image/png');
  for (const big of [
    pngOf(1025, 10),
    pngOf(10, 2000),
    jpegOf(4000, 10),
    webpOf('VP8X', 10, 1025),
    webpOf('VP8L', 2000, 10),
  ])
    assert.throws(() => validateChannelIcon(big), code('ICON_DIMENSIONS_REJECTED'));
  // a signature without a readable header, and a zero size
  assert.throws(
    () => validateChannelIcon(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])),
    code('ICON_DIMENSIONS_REJECTED'),
  );
  assert.throws(
    () => validateChannelIcon(Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
    code('ICON_DIMENSIONS_REJECTED'),
  );
  assert.throws(() => validateChannelIcon(pngOf(0, 5)), code('ICON_DIMENSIONS_REJECTED'));
});

test('an upload body is read with a cap', async () => {
  const stream = (chunks: Buffer[]) => Object.assign(Readable.from(chunks), { resume: () => 0 });
  assert.equal((await readIconBody(stream([PNG, PNG]))).length, PNG.length * 2);
  await assert.rejects(
    readIconBody(stream([Buffer.alloc(40_000), Buffer.alloc(40_000)])),
    code('ICON_TOO_LARGE'),
  );
  await assert.rejects(readIconBody(stream([PNG]), 1_000_000), code('ICON_TOO_LARGE'));
});

test('an icon is served so that a browser can only draw it', () => {
  const headers = iconHeaders('image/png', new Date(1000));
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Content-Security-Policy'], "default-src 'none'");
  assert.match(headers['Cache-Control'], /^private/);
  assert.equal(headers['Content-Type'], 'image/png');
});

test('If-None-Match matches a strong or weak tag in a list, or a star, and nothing else', async () => {
  const { etagMatches } = await import('./chat-channel-common.js');
  const tag = '"abc"';
  assert.equal(etagMatches(tag, tag), true);
  assert.equal(etagMatches('W/"abc"', tag), true);
  assert.equal(etagMatches('"x", W/"abc"', tag), true);
  assert.equal(etagMatches(['"x"', '"abc"'], tag), true);
  assert.equal(etagMatches('*', tag), true);
  for (const header of [undefined, '', '"abcd"', 'abc', '"ab"'])
    assert.equal(etagMatches(header, tag), false, String(header));
});
