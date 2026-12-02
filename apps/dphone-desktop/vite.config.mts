/**
 * Renderer build of D-Phone desktop (#1106): a local page loaded from file://, so every path is relative.
 * The protocol package ships CommonJS; the renderer takes its TypeScript source instead so it bundles as ESM
 * and never pulls in the Node-only simulator.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const protocolSource = fileURLToPath(
  new URL('../../packages/device-protocol/src/protocol.ts', import.meta.url),
);

export default defineConfig({
  root: 'src/renderer',
  base: './',
  publicDir: false,
  resolve: { alias: { '@d-contact/device-protocol/protocol': protocolSource } },
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: true,
    // one local page loaded from disk: chunk size has no network cost
    chunkSizeWarningLimit: 2000,
  },
});
