import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { DPHONE_EMBEDDED_LIFESPANS, syncDphoneClient } from './keycloak-dphone-embedded-setup.mjs';

/**
 * #1108 (ADR-039 item 4): the Keycloak public client `dphone-mobile` for D-Phone on Android
 *
 * - native app flow (RFC 8252): Authorization Code + PKCE S256 in a Chrome Custom Tab, redirect to the app's
 *   private-use scheme `app.dcontact.dphone:/oauth` (reverse domain of a name D-Contact controls)
 * - no web origins; same token contract and lifespans as `dphone-embedded` / `dphone-desktop`
 *
 * idempotent - can be re-run
 */
export const DPHONE_MOBILE_CLIENT = 'dphone-mobile';
export const DPHONE_MOBILE_REDIRECT = 'app.dcontact.dphone:/oauth';

export function dphoneMobileClient(template) {
  return {
    clientId: DPHONE_MOBILE_CLIENT,
    name: 'D-Phone mobile',
    protocol: 'openid-connect',
    publicClient: true,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    frontchannelLogout: false,
    redirectUris: [DPHONE_MOBILE_REDIRECT],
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

export async function setupDphoneMobile() {
  await syncDphoneClient(DPHONE_MOBILE_CLIENT, dphoneMobileClient);
  return { client: DPHONE_MOBILE_CLIENT, redirectUri: DPHONE_MOBILE_REDIRECT };
}

const invokedUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedUrl === import.meta.url) {
  try {
    const result = await setupDphoneMobile();
    console.log(
      JSON.stringify({ type: 'keycloak.dphone_mobile.setup', status: 'PASS', ...result }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: 'keycloak.dphone_mobile.setup',
        status: 'FAIL',
        error: String(error.message),
      }),
    );
    process.exitCode = 1;
  }
}
