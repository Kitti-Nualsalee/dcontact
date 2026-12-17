import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { DPHONE_EMBEDDED_LIFESPANS, syncDphoneClient } from './keycloak-dphone-embedded-setup.mjs';

/**
 * #1186 (ADR-039 item 4): the Keycloak public client `dphone-extension` for the D-Phone Chrome extension
 *
 * - Authorization Code + PKCE S256 through `chrome.identity`, which only hands the answer to the extension whose ID is
 *   in the redirect address; the ID is fixed by the public key in the manifest (hub-config.ts)
 * - the only web origin is the extension itself: its page calls the token endpoint
 * - same token contract and lifespans as `dphone-embedded`, as the other D-Phone devices
 *
 * idempotent - can be re-run
 */
export const DPHONE_EXTENSION_CLIENT = 'dphone-extension';
export const DPHONE_EXTENSION_ID = 'cfcojcndihdelcinklfnpneennghhcjl';
export const DPHONE_EXTENSION_REDIRECT = `https://${DPHONE_EXTENSION_ID}.chromiumapp.org/`;

export function dphoneExtensionClient(template) {
  return {
    clientId: DPHONE_EXTENSION_CLIENT,
    name: 'D-Phone Chrome extension',
    protocol: 'openid-connect',
    publicClient: true,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    frontchannelLogout: false,
    redirectUris: [DPHONE_EXTENSION_REDIRECT],
    webOrigins: [`chrome-extension://${DPHONE_EXTENSION_ID}`],
    fullScopeAllowed: template.fullScopeAllowed ?? true,
    attributes: {
      'pkce.code.challenge.method': 'S256',
      'access.token.lifespan': String(DPHONE_EMBEDDED_LIFESPANS.accessTokenSeconds),
      'client.session.idle.timeout': String(DPHONE_EMBEDDED_LIFESPANS.sessionIdleSeconds),
      'client.session.max.lifespan': String(DPHONE_EMBEDDED_LIFESPANS.sessionMaxSeconds),
      'post.logout.redirect.uris': '',
      'oauth2.device.authorization.grant.enabled': 'false',
      'oidc.ciba.grant.enabled': 'false',
    },
    protocolMappers: (template.protocolMappers ?? []).map(({ id: _id, ...mapper }) => mapper),
  };
}

export async function setupDphoneExtension() {
  await syncDphoneClient(DPHONE_EXTENSION_CLIENT, dphoneExtensionClient);
  return { client: DPHONE_EXTENSION_CLIENT, redirectUri: DPHONE_EXTENSION_REDIRECT };
}

const invokedUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedUrl === import.meta.url) {
  try {
    const result = await setupDphoneExtension();
    console.log(
      JSON.stringify({ type: 'keycloak.dphone_extension.setup', status: 'PASS', ...result }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: 'keycloak.dphone_extension.setup',
        status: 'FAIL',
        error: String(error.message),
      }),
    );
    process.exitCode = 1;
  }
}
