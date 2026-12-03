import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/**
 * #1121: realm settings Solo needs once its sign-in page is reachable from the internet (phone host, Cloudflare Tunnel)
 *
 * - brute force detection: an account is locked for a while after repeated failures, for the login page and the
 *   password grant alike (the readiness client keeps its direct grant for the Solo seed)
 * - the two event demo clients of the dev realm are disabled: their secrets are in Git and Solo does not use them
 *
 * Runs against the Admin API (KEYCLOAK_ADMIN_URL + bootstrap admin), idempotent - can be re-run
 */
const realm = process.env.KEYCLOAK_REALM ?? 'dcontact';
const baseUrl = (process.env.KEYCLOAK_ADMIN_URL ?? 'http://localhost:8081').replace(/\/$/, '');
const username =
  process.env.KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME ?? process.env.KEYCLOAK_ADMIN_USERNAME ?? 'admin';
const password =
  process.env.KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD ?? process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin';

export const BRUTE_FORCE = Object.freeze({
  bruteForceProtected: true,
  permanentLockout: false,
  failureFactor: 10,
  waitIncrementSeconds: 60,
  maxFailureWaitSeconds: 900,
  maxDeltaTimeSeconds: 43_200,
  quickLoginCheckMilliSeconds: 1000,
  minimumQuickLoginWaitSeconds: 60,
});
export const UNUSED_CLIENTS = Object.freeze(['dcontact-events-demo', 'dcontact-events-demo-two']);

async function call(path, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? form : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path.split('?')[0]} failed (${response.status})`);
  const text = await response.text();
  return text ? JSON.parse(text) : undefined;
}

export async function hardenSoloRealm() {
  const { access_token: token } = await call('/realms/master/protocol/openid-connect/token', {
    method: 'POST',
    form: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username,
      password,
    }),
  });
  const realmPath = `/admin/realms/${encodeURIComponent(realm)}`;
  await call(realmPath, { method: 'PUT', token, body: { ...BRUTE_FORCE } });
  const disabled = [];
  for (const clientId of UNUSED_CLIENTS) {
    const [client] = await call(`${realmPath}/clients?clientId=${encodeURIComponent(clientId)}`, {
      token,
    });
    if (!client) continue;
    if (client.enabled) {
      await call(`${realmPath}/clients/${client.id}`, {
        method: 'PUT',
        token,
        body: { ...client, enabled: false },
      });
    }
    disabled.push(clientId);
  }
  return { realm, bruteForceProtected: true, disabledClients: disabled };
}

const invokedUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedUrl === import.meta.url) {
  try {
    console.log(
      JSON.stringify({
        type: 'keycloak.solo_hardening',
        status: 'PASS',
        ...(await hardenSoloRealm()),
      }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: 'keycloak.solo_hardening',
        status: 'FAIL',
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
  }
}
