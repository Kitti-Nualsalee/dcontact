#!/usr/bin/env node
/**
 * The Electron binary is not downloaded on `pnpm install` (root `pnpm.neverBuiltDependencies`) so CI jobs and
 * server images that never run the desktop app skip about 100 MB. Running or packaging the app fetches it once.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const electronDir = dirname(require.resolve('electron/package.json'));
if (!existsSync(join(electronDir, 'path.txt'))) {
  execFileSync(process.execPath, [join(electronDir, 'install.js')], { stdio: 'inherit' });
}
