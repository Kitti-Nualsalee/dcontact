import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('#1340 the embed finds its files from its own script: hosting puts it under a prefix, where /assets/ is another page', async () => {
  const config = await readFile(new URL('../../vite.embed.config.ts', import.meta.url), 'utf8');
  assert.match(config, /^ {2}base: '\.\/',$/m);
});
