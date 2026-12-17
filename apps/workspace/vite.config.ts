/**
 * E1.11 (#485): Workspace allows no one to embed it (`frame-ancestors 'none'` including `/dphone`) — production hosting
 * must send this same header on every Workspace page; embedding goes only through the API's `/dphone/embed`
 *
 * the embedded dphone has its own build in `vite.embed.config.ts`
 */
import { defineConfig, type Plugin } from 'vite';

const headers = { 'Content-Security-Policy': "frame-ancestors 'none'" };

/** the e2e server has no API and would answer any path with the page; without Device Hub the real one has no such route */
const withoutDeviceHub: Plugin = {
  name: 'e2e-without-device-hub',
  configureServer(server) {
    server.middlewares.use('/api/v1/workspace/agent/voice-devices', (_request, response) => {
      response.statusCode = 404;
      response.end();
    });
  },
};

export default defineConfig(({ mode }) => ({
  plugins: mode === 'e2e' ? [withoutDeviceHub] : [],
  server: { headers },
  preview: { headers },
  // E1.14: the `embed` entry is built separately by `vite.embed.config.ts` (CSS bundled into one file for the shell to put in a <link>)
}));
