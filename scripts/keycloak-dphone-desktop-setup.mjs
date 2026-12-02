import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { DPHONE_EMBEDDED_LIFESPANS, syncDphoneClient } from './keycloak-dphone-embedded-setup.mjs';

/**
 * #1106 (ADR-039 item 4): the Keycloak public client `dphone-desktop` for the D-Phone desktop app
 *
 * - native app flow (RFC 8252): Authorization Code + PKCE S256 in the system browser with a loopback redirect
 *   `http://127.0.0.1/callback`; Keycloak accepts any port on a registered loopback address
 * - no web origins (the app calls the API from its own page, not from a browser origin)
 * - same token contract and lifespans as `dphone-embedded`: mappers and client scopes copied from the template
 *   client, access token 5 minutes, session idle 30 minutes / max 10 hours (one shift)
 *
 * idempotent - can be re-run
 */
export const DPHONE_DESKTOP_CLIENT = 'dphone-desktop';
export const DPHONE_DESKTOP_REDIRECT = 'http://127.0.0.1/callback';

export function dphoneDesktopClient(template) {
  return {
    clientId: DPHONE_DESKTOP_CLIENT,
    name: 'D-Phone desktop',
    protocol: 'openid-connect',
    publicClient: true,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    frontchannelLogout: false,
    redirectUris: [DPHONE_DESKTOP_REDIRECT],
    webOrigins: [],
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

export async function setupDphoneDesktop() {
  await syncDphoneClient(DPHONE_DESKTOP_CLIENT, dphoneDesktopClient);
  return { client: DPHONE_DESKTOP_CLIENT, redirectUri: DPHONE_DESKTOP_REDIRECT };
}

const invokedUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedUrl === import.meta.url) {
  try {
    const result = await setupDphoneDesktop();
    console.log(
      JSON.stringify({ type: 'keycloak.dphone_desktop.setup', status: 'PASS', ...result }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: 'keycloak.dphone_desktop.setup',
        status: 'FAIL',
        error: String(error.message),
      }),
    );
    process.exitCode = 1;
  }
}
