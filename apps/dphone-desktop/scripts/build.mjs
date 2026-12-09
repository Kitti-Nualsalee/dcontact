#!/usr/bin/env node
/**
 * Builds D-Phone desktop into `dist/` (#1106):
 * - main and preload: esbuild bundles to CommonJS with `electron` external, so the packaged app needs no node_modules
 * - renderer: Vite
 * - brand icons copied from `@d-contact/ui`
 */
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { build as vite } from 'vite';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

rmSync(dist, { recursive: true, force: true });

const shared = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'warning',
  define: { __APP_VERSION__: JSON.stringify(version) },
};
await esbuild({
  ...shared,
  entryPoints: [join(root, 'src/main/main.ts')],
  outfile: join(dist, 'main/main.js'),
});
await esbuild({
  ...shared,
  entryPoints: [join(root, 'src/preload/preload.ts')],
  outfile: join(dist, 'preload/preload.js'),
});

await vite({
  configFile: join(root, 'vite.config.mts'),
  root: join(root, 'src/renderer'),
  logLevel: 'warn',
});

const brand = join(root, '../../packages/ui/assets/brand');
mkdirSync(join(dist, 'assets'), { recursive: true });
cpSync(join(brand, 'd-contact-icon-512.png'), join(dist, 'assets/icon.png'));
cpSync(join(brand, 'd-contact-icon-64.png'), join(dist, 'assets/tray.png'));
cpSync(join(brand, 'd-contact-icon-192.png'), join(dist, 'renderer/icon-192.png'));
console.log(`built D-Phone desktop ${version} into dist/`);
