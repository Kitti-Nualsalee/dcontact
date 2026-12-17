import { defineConfig, loadEnv } from 'vite';
import { extensionManifest, readHubConfig } from './src/dphone-extension/hub-config.js';
import { deviceProtocolSources } from './device-protocol-sources.js';

function workspaceUrl(value: string): URL {
  const url = new URL(value);
  const isLocalHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (
    (!isLocalHttp && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('D_PHONE_WORKSPACE_ORIGIN must be an HTTPS origin or an HTTP loopback origin');
  }
  return url;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'D_PHONE_');
  const url = workspaceUrl(env.D_PHONE_WORKSPACE_ORIGIN ?? 'http://localhost:5173');
  const hub = readHubConfig(env);
  return {
    base: './',
    resolve: { alias: deviceProtocolSources },
    define: {
      __D_PHONE_WORKSPACE_ORIGIN__: JSON.stringify(url.origin),
      __D_PHONE_HUB__: JSON.stringify(hub ?? null),
    },
    plugins: [
      {
        name: 'd-phone-manifest',
        generateBundle() {
          this.emitFile({
            type: 'asset',
            fileName: 'manifest.json',
            source: JSON.stringify(extensionManifest({ workspace: url, hub }), null, 2),
          });
        },
      },
    ],
    build: {
      outDir: env.D_PHONE_OUT_DIR || 'dist-dphone-extension',
      rollupOptions: {
        input: { phone: 'extension.html', worker: 'src/dphone-extension/worker.ts' },
        output: {
          entryFileNames: (chunk) =>
            chunk.name === 'worker' ? 'worker.js' : 'assets/[name]-[hash].js',
        },
      },
    },
  };
});
