import { defineConfig } from 'vite';

/**
 * #1201: the Flow Designer checks flows in the browser with the same compiler the API runs.
 * `@d-contact/flow-engine` and `@d-contact/expression` are linked workspace packages built as CommonJS,
 * so Vite has to convert them: pre-bundled in dev, through the CommonJS plugin in the build.
 */
export default defineConfig({
  optimizeDeps: { include: ['@d-contact/flow-engine'] },
  build: {
    commonjsOptions: {
      include: [/node_modules/, /packages\/(flow-engine|expression)\/dist\//],
    },
  },
});
