/** Where the extension signs in and which Device Hub it joins (#1186). Set when it is built; see docs/dphone-extension.md */
export interface HubConfig {
  apiUrl: string;
  issuer: string;
  clientId: string;
}

/**
 * The public half of a key whose private half was thrown away: it only fixes the extension ID, and with it the address
 * Keycloak sends the sign-in back to, on every computer. ID: cfcojcndihdelcinklfnpneennghhcjl
 */
export const EXTENSION_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAy+vvTFgWywhCIsq91fo9pUggXSULjjXPdXTpEpmWMydNFaSm8j17w8DxGKn8NHgOTZ8rXTvsztTpknfnHSmXFvrK5iL1zuO/3ckcGhGClGz7pEp9XyUt70ugIim3jq+D16jexanmTvSIeVOh9Bm1KK+ao2e4llhhqqJlsJij4UXQvSGKHOY4hNZLl9telsFOIbOx6rcB0A4iTE+2z3hy/cP6MCOh2PtFFXqGbI8jGE31XYwtvwDJcbXkzR/hL29t5nfrAtK82vje/A/3afqqcYIwoVLWnJjg9/fj77japrSRZihSlxUkkqA1XGQaRYvQaEEUXc0GfCZ+B62i3bhyGQIDAQAB';

type Environment = Record<string, string | undefined>;

/** https, or http on this computer; nothing but a place */
function serverUrl(name: string, value: string): string {
  const url = new URL(value);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (
    (!local && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(`${name} must be an HTTPS address or an HTTP loopback address`);
  return url.href.replace(/\/$/, '');
}

/**
 * `undefined` without D_PHONE_API_URL and D_PHONE_OIDC_ISSUER: a system without Device Hub, where Workspace hands the
 * line over through the Chrome port (ADR-037)
 */
export function readHubConfig(env: Environment): HubConfig | undefined {
  const { D_PHONE_API_URL: api, D_PHONE_OIDC_ISSUER: issuer } = env;
  if (!api && !issuer) return undefined;
  if (!api || !issuer)
    throw new Error('D_PHONE_API_URL and D_PHONE_OIDC_ISSUER must be set together');
  const clientId = env.D_PHONE_OIDC_CLIENT_ID || 'dphone-extension';
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(clientId))
    throw new Error('D_PHONE_OIDC_CLIENT_ID is invalid');
  return {
    apiUrl: serverUrl('D_PHONE_API_URL', api),
    issuer: serverUrl('D_PHONE_OIDC_ISSUER', issuer),
    clientId,
  };
}

export function hubUrl(apiUrl: string, socketPath: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}${socketPath}`;
  return url.href;
}

/** what the extension asks Chrome for; with a Hub it takes nothing from Workspace, so no page may connect to it */
export function extensionManifest(input: { workspace: URL; hub: HubConfig | undefined }) {
  const { workspace, hub } = input;
  const local = 'ws://localhost:* ws://127.0.0.1:*';
  const servers = hub
    ? ` ${[...new Set([new URL(hub.apiUrl).origin, new URL(hub.issuer).origin])].join(' ')}`
    : '';
  return {
    manifest_version: 3,
    minimum_chrome_version: '116',
    name: 'D-Phone',
    version: '0.1.0',
    description: 'D-Contact Workspace softphone',
    icons: { 32: 'favicon-32.png', 64: 'd-contact-icon-64.png' },
    action: { default_title: 'D-Phone', default_icon: { 32: 'favicon-32.png' } },
    background: { service_worker: 'worker.js', type: 'module' },
    ...(hub
      ? // nobody may connect: without this key every other extension could
        {
          key: EXTENSION_KEY,
          permissions: ['identity', 'storage'],
          externally_connectable: { ids: [] },
        }
      : // Match patterns do not fence ports. The receiving document checks the full origin.
        {
          externally_connectable: {
            matches: [`${workspace.protocol}//${workspace.hostname}/*`],
          },
        }),
    content_security_policy: {
      extension_pages: `script-src 'self'; object-src 'self'; connect-src wss: ${local}${servers}; frame-ancestors 'none'`,
    },
  };
}
