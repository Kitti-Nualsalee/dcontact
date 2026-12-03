#!/usr/bin/env node
/**
 * The Electron binary is not downloaded on `pnpm install` (root `pnpm.neverBuiltDependencies`) so CI jobs and
 * server images that never run the desktop app skip about 100 MB. Running or packaging the app fetches it once.
 *
 * Electron's own install.js `require()`s the ESM-only `@electron/get`, which needs Node 22.12+. The repo runs on
 * Node 20, so this does the same steps with a dynamic import: download the pinned version, verify it against the
 * checksums shipped in the electron package, unzip, and write `path.txt`.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const electronDir = dirname(require.resolve('electron/package.json'));
const electronRequire = createRequire(join(electronDir, 'package.json'));
const { version } = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8'));

const platform = process.env.ELECTRON_INSTALL_PLATFORM ?? process.platform;
const arch = process.env.ELECTRON_INSTALL_ARCH ?? process.arch;
const executable = {
  darwin: 'Electron.app/Contents/MacOS/Electron',
  win32: 'electron.exe',
  linux: 'electron',
}[platform];
if (!executable) throw new Error(`Electron is not available on ${platform}`);

const dist = join(electronDir, 'dist');
const installed =
  existsSync(join(electronDir, 'path.txt')) &&
  readFileSync(join(electronDir, 'path.txt'), 'utf8') === executable &&
  existsSync(join(dist, 'version')) &&
  readFileSync(join(dist, 'version'), 'utf8').replace(/^v/, '').trim() === version &&
  existsSync(join(dist, executable));

if (!installed) {
  const load = (name) => import(pathToFileURL(electronRequire.resolve(name)).href);
  const { downloadArtifact } = await load('@electron/get');
  const zipPath = await downloadArtifact({
    version,
    artifactName: 'electron',
    platform,
    arch,
    checksums: JSON.parse(readFileSync(join(electronDir, 'checksums.json'), 'utf8')),
  });
  const { extract } = await load('@electron-internal/extract-zip');
  await extract(zipPath, { dir: dist });
  if (existsSync(join(dist, 'electron.d.ts')))
    renameSync(join(dist, 'electron.d.ts'), join(electronDir, 'electron.d.ts'));
  writeFileSync(join(electronDir, 'path.txt'), executable);
  console.log(`installed Electron ${version} for ${platform}-${arch}`);
}
