import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VoicePromptFiles } from './voice-prompt-files.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';

function setup(t: test.TestContext) {
  const hostDirectory = mkdtempSync(join(tmpdir(), 'prompts-'));
  t.after(() => rmSync(hostDirectory, { recursive: true, force: true }));
  const asked: string[] = [];
  const missing = new Set<string>();
  const clock = { now: Date.now() };
  const files = new VoicePromptFiles({
    reader: {
      get: async (key) => {
        asked.push(key);
        if (missing.has(key)) throw new Error('NoSuchKey');
        return Buffer.from(key);
      },
    },
    telephonyDirectory: '/fs/prompts',
    hostDirectory,
    now: () => clock.now,
  });
  return { files, hostDirectory, asked, missing, clock };
}

test('a file is fetched once, kept, and given as FreeSWITCH sees it', async (t) => {
  const { files, hostDirectory, asked } = setup(t);
  const expected = `/fs/prompts/${TENANT}/${A}.wav`;
  assert.deepEqual(await files.paths(TENANT, [A, A]), [expected, expected]);
  assert.deepEqual(await files.paths(TENANT, [A]), [expected]);
  assert.deepEqual(asked, [`${TENANT}/${A}.wav`]);
  assert.equal(readFileSync(join(hostDirectory, TENANT, `${A}.wav`), 'utf8'), `${TENANT}/${A}.wav`);
  assert.equal(readdirSync(join(hostDirectory, TENANT)).length, 1, 'no draft is left');
});

test('a missing file is left out and not asked for again at once', async (t) => {
  const { files, asked, missing, clock } = setup(t);
  missing.add(`${TENANT}/${B}.wav`);
  assert.equal((await files.paths(TENANT, [A, B])).length, 1);
  assert.equal((await files.paths(TENANT, [B])).length, 0);
  assert.equal(asked.length, 2);
  missing.clear();
  clock.now += 31_000;
  assert.equal((await files.paths(TENANT, [B])).length, 1);
});

test('ids that are not ids never reach the disk or storage', async (t) => {
  const { files, asked } = setup(t);
  assert.deepEqual(await files.paths(TENANT, ['../../etc/passwd', A.toUpperCase() + 'x']), []);
  assert.deepEqual(await files.paths('..', [A]), []);
  assert.deepEqual(asked, []);
});

test('copies nobody used for a week are removed', async (t) => {
  const { files, hostDirectory, clock } = setup(t);
  await files.paths(TENANT, [A, B]);
  const old = clock.now / 1_000 - 8 * 86_400;
  for (const id of [A, B]) utimesSync(join(hostDirectory, TENANT, `${id}.wav`), old, old);
  await files.paths(TENANT, [B]); // used now
  assert.equal(await files.prune(), 1);
  assert.equal(existsSync(join(hostDirectory, TENANT, `${A}.wav`)), false);
  assert.equal(existsSync(join(hostDirectory, TENANT, `${B}.wav`)), true);
});
