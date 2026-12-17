import { fileURLToPath } from 'node:url';

const source = (file: string) =>
  fileURLToPath(new URL(`../../packages/device-protocol/src/${file}`, import.meta.url));

/** The protocol package ships CommonJS: a browser bundle takes its sources, and never the Node-only simulator */
export const deviceProtocolSources = Object.fromEntries(
  ['protocol', 'client', 'call-log', 'media-watch'].map((name) => [
    `@d-contact/device-protocol/${name}`,
    source(`${name}.ts`),
  ]),
);
