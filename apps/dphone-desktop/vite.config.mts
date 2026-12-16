/**
 * Renderer build of D-Phone desktop (#1106): a local page loaded from file://, so every path is relative.
 * The protocol package ships CommonJS; the renderer takes its TypeScript sources (protocol, client) instead so it bundles as ESM
 * and never pulls in the Node-only simulator.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const source = (file: string) =>
  fileURLToPath(new URL(`../../packages/device-protocol/src/${file}`, import.meta.url));

export default defineConfig({
  root: 'src/renderer',
  base: './',
  publicDir: false,
  resolve: {
    alias: {
      '@d-contact/device-protocol/protocol': source('protocol.ts'),
      '@d-contact/device-protocol/client': source('client.ts'),
      '@d-contact/device-protocol/call-log': source('call-log.ts'),
      '@d-contact/device-protocol/call-work': source('call-work.ts'),
      '@d-contact/device-protocol/media-watch': source('media-watch.ts'),
    },
  },
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: true,
    // one local page loaded from disk: chunk size has no network cost
    chunkSizeWarningLimit: 2000,
  },
});
