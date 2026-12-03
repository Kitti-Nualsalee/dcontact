import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withOwnedIdentityFields } from './keycloak-identity-profile.mjs';

/**
 * U1.6 (#434): sets up the UAT Keycloak realm and creates the maker/reviewer accounts from a secret input
 *
 * - `--config`: render `infra/keycloak/realm-dcontact.uat.json` with env (`${env.NAME}`) and create the realm
 *   if it does not exist yet, or reconcile what UAT needs (the Console client, OTP, Organization, user profile)
 * - `--users <file>`: create/update accounts from a JSON file the operator drops from the secret store - never committed to Git
 *
 * calls the admin REST only through the internal compose network (the proxy closes `/auth/admin` and the master realm)
 * never prints passwords, tokens or values from the accounts file to a log; hitting a stop condition (#434) = stop immediately
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const UAT_REALM = 'dcontact';
export const UAT_CONSOLE_CLIENT_ID = 'dcontact-uat-console';
export const UAT_REALM_TEMPLATE = 'infra/keycloak/realm-dcontact.uat.json';
export const UAT_REALM_ENV = Object.freeze([
  'UAT_HOST',
  'UAT_TENANT_ID',
  'UAT_TENANT_SLUG',
  'UAT_TENANT_NAME',
  'UAT_ORGANIZATION_DOMAIN',
]);
const IDENTITY_ATTRIBUTES = Object.freeze(['tenant_id', 'tenant_slug', 'dc_user_id']);
/** credentials known in dev/seed - UAT must not reuse them (stop condition: shared credentials) */
export const KNOWN_DEV_PASSWORDS = Object.freeze([
  'admin',
  'admin1234',
  'agent1234',
  'dcontact',
  'dcontact-secret',
  'dcontact_app',
  'dcontact_platform',
  'dcontact_provisioner',
  'ClueCon',
]);
/** dev seed accounts use the `.local` domain (e.g. `admin@demo.local`) */
const DEV_ACCOUNT_DOMAIN = /\.local$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** #685: the Platform API client (the same value as keycloak-platform-setup.mjs - the ops image does not have that file) */
export const PLATFORM_API_CLIENT = 'dcontact-platform-api';

export class UatKeycloakError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.name = 'UatKeycloakError';
  }
}

/** Replace `${env.NAME}` with the value from env - any missing one = fail closed; no placeholder may remain */
export function renderRealm(template, environment) {
  const missing = new Set();
  const rendered = JSON.parse(JSON.stringify(template), (_key, value) =>
    typeof value === 'string'
      ? value.replace(/\$\{env\.([A-Z0-9_]+)\}/g, (_match, name) => {
          const resolved = environment[name];
          if (!resolved) {
            missing.add(name);
            return '';
          }
          return resolved;
        })
      : value,
  );
  if (missing.size > 0) {
    throw new UatKeycloakError('REALM_ENV_MISSING', [...missing].sort().join(', '));
  }
  if (!/^[a-z0-9.-]+$/i.test(environment.UAT_HOST) || /localhost/i.test(environment.UAT_HOST)) {
    throw new UatKeycloakError('REALM_ENV_INVALID', 'UAT_HOST');
  }
  if (!UUID.test(environment.UAT_TENANT_ID)) {
    throw new UatKeycloakError('REALM_ENV_INVALID', 'UAT_TENANT_ID');
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(environment.UAT_TENANT_SLUG)) {
    throw new UatKeycloakError('REALM_ENV_INVALID', 'UAT_TENANT_SLUG');
  }
  const additional = environment.UAT_ADDITIONAL_TENANT_SLUGS ?? '';
  const entries = additional === '' ? [] : additional.split(',').map((entry) => entry.trim());
  if (
    entries.length > 50 ||
    entries.some(
      (entry) =>
        entry.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(entry) ||
        entry.includes('--'),
    )
  ) {
    throw new UatKeycloakError('REALM_ENV_INVALID', 'UAT_ADDITIONAL_TENANT_SLUGS');
  }
  const consoleClient = rendered.clients.find(
    (client) => client.clientId === UAT_CONSOLE_CLIENT_ID,
  );
  if (!consoleClient) throw new UatKeycloakError('KEYCLOAK_CLIENT_MISSING', UAT_CONSOLE_CLIENT_ID);
  const aliases = [...new Set([environment.UAT_TENANT_SLUG, ...entries])].sort();
  consoleClient.redirectUris = aliases.map(
    (alias) => `https://${environment.UAT_HOST}/?tenant=${alias}`,
  );
  consoleClient.attributes['post.logout.redirect.uris'] = consoleClient.redirectUris.join('##');
  if (environment.UAT_WORKSPACE_HOST) {
    const host = environment.UAT_WORKSPACE_HOST;
    if (
      !/^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/i.test(host) ||
      /localhost/i.test(host) ||
      host.toLowerCase() === environment.UAT_HOST.toLowerCase()
    ) {
      throw new UatKeycloakError('REALM_ENV_INVALID', 'UAT_WORKSPACE_HOST');
    }
    const source = rendered.clients.find((client) => client.clientId === UAT_CONSOLE_CLIENT_ID);
    if (!source) throw new UatKeycloakError('KEYCLOAK_CLIENT_MISSING', UAT_CONSOLE_CLIENT_ID);
    const workspace = structuredClone(source);
    workspace.clientId = 'dcontact-uat-workspace';
    workspace.name = 'D-Contact UAT Workspace';
    workspace.redirectUris = [`https://${host}/?tenant=${environment.UAT_TENANT_SLUG}`];
    workspace.webOrigins = [`https://${host}`];
    if (workspace.attributes?.['post.logout.redirect.uris']) {
      workspace.attributes['post.logout.redirect.uris'] = workspace.redirectUris[0];
    }
    rendered.clients.push(workspace);
  }
  return rendered;
}

const TENANT_ALIAS = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** per-tenant redirect of the Console (`<origin>/?tenant=<slug>`) where the origin matches - no other path/query/fragment is accepted */
function tenantConsoleRedirect(uri, origin) {
  let url;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  const tenant = url.searchParams.get('tenant') ?? '';
  return (
    url.origin === origin &&
    url.pathname === '/' &&
    !url.hash &&
    [...url.searchParams.keys()].length === 1 &&
    uri === `${origin}/?tenant=${tenant}` &&
    tenant.length <= 63 &&
    TENANT_ALIAS.test(tenant) &&
    !tenant.includes('--')
  );
}

/**
 * #907: the provisioning saga adds per-tenant redirects to the Console client itself - the config/redirect tool must not remove them
 * returns a new desired set that merges the tenant redirects in the current client (only the exact form of the same origin)
 */
export function mergeTenantConsoleRedirects(desired, current) {
  const origin = new URL(desired.redirectUris[0]).origin;
  const preserved = (current?.redirectUris ?? []).filter((uri) =>
    tenantConsoleRedirect(uri, origin),
  );
  const redirectUris = [...new Set([...desired.redirectUris, ...preserved])].sort();
  return {
    ...desired,
    redirectUris,
    attributes: { ...desired.attributes, 'post.logout.redirect.uris': redirectUris.join('##') },
  };
}

/** digest of the rendered realm config (no secret) - recorded in the deployment record */
export function realmConfigDigest(rendered) {
  return `sha256:${createHash('sha256').update(canonicalJson(rendered)).digest('hex')}`;
}

/** change only the Console redirects without reconciling the shared realm or required actions */
export async function reconcileConsoleRedirects(
  admin,
  rendered,
  { apply = false, expectedDigest } = {},
) {
  const base = `/admin/realms/${encodeURIComponent(rendered.realm)}`;
  const matches = await admin.call(
    `${base}/clients?clientId=${encodeURIComponent(UAT_CONSOLE_CLIENT_ID)}`,
  );
  if (matches.length !== 1 || !matches[0].id) throw new UatKeycloakError('KEYCLOAK_CLIENT_MISSING');
  const path = `${base}/clients/${encodeURIComponent(matches[0].id)}`;
  const current = await admin.call(path);
  const renderedConsole = rendered.clients.find(
    (client) => client.clientId === UAT_CONSOLE_CLIENT_ID,
  );
  const desired = renderedConsole && mergeTenantConsoleRedirects(renderedConsole, current);
  if (
    !desired ||
    current.clientId !== UAT_CONSOLE_CLIENT_ID ||
    current.publicClient !== true ||
    current.attributes?.['pkce.code.challenge.method'] !== 'S256'
  ) {
    throw new UatKeycloakError('CONSOLE_CLIENT_UNEXPECTED');
  }
  // Keycloak returns redirectUris in an order different from what was sent, so sort before hashing so the digest does not depend on order
  const state = (client) => ({
    redirectUris: [...(client.redirectUris ?? [])].sort(),
    postLogoutRedirectUris: (client.attributes?.['post.logout.redirect.uris'] ?? '')
      .split('##')
      .filter(Boolean)
      .sort()
      .join('##'),
  });
  const digest = (client) =>
    `sha256:${createHash('sha256')
      .update(canonicalJson(state(client)))
      .digest('hex')}`;
  const before = digest(current);
  const target = digest(desired);
  if (apply) {
    if (!/^sha256:[0-9a-f]{64}$/.test(expectedDigest ?? '') || expectedDigest !== before) {
      throw new UatKeycloakError('CONSOLE_REDIRECT_STATE_CHANGED');
    }
    if (before !== target) {
      await admin.call(path, {
        method: 'PUT',
        body: {
          ...current,
          redirectUris: desired.redirectUris,
          attributes: {
            ...current.attributes,
            'post.logout.redirect.uris': desired.attributes['post.logout.redirect.uris'],
          },
        },
      });
    }
    const verified = await admin.call(path);
    if (digest(verified) !== target) throw new UatKeycloakError('CONSOLE_REDIRECT_VERIFY_FAILED');
  }
  return {
    type: 'u1.uat.console-redirects',
    mode: apply ? 'apply' : 'check',
    beforeDigest: before,
    targetDigest: target,
    changed: before !== target,
    redirectCount: desired.redirectUris.length,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function assertNotDevCredential(name, value) {
  if (!value) throw new UatKeycloakError('CREDENTIAL_MISSING', name);
  if (KNOWN_DEV_PASSWORDS.includes(value)) {
    throw new UatKeycloakError('SHARED_CREDENTIAL_WITH_DEV', name);
  }
}

/**
 * Validate the accounts file: needs at least one maker and one reviewer, different accounts/different dc_user_id (maker-checker),
 * no dev account or password, and the initial password is always temporary
 */
export function validateAccounts(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.accounts)) {
    throw new UatKeycloakError('ACCOUNTS_INVALID', 'accounts');
  }
  const accounts = input.accounts.map((account, index) => {
    const field = (name) => `accounts.${index}.${name}`;
    if (!account || typeof account !== 'object') {
      throw new UatKeycloakError('ACCOUNTS_INVALID', `accounts.${index}`);
    }
    for (const name of ['username', 'email', 'firstName', 'lastName', 'dcUserId', 'role']) {
      if (typeof account[name] !== 'string' || account[name].trim() === '') {
        throw new UatKeycloakError('ACCOUNTS_INVALID', field(name));
      }
    }
    if (!['maker', 'reviewer'].includes(account.role)) {
      throw new UatKeycloakError('ACCOUNTS_INVALID', field('role'));
    }
    if (!UUID.test(account.dcUserId))
      throw new UatKeycloakError('ACCOUNTS_INVALID', field('dcUserId'));
    if (DEV_ACCOUNT_DOMAIN.test(account.username) || DEV_ACCOUNT_DOMAIN.test(account.email)) {
      throw new UatKeycloakError('SHARED_CREDENTIAL_WITH_DEV', field('username'));
    }
    if (account.temporaryPassword !== undefined) {
      assertNotDevCredential(field('temporaryPassword'), account.temporaryPassword);
      if (String(account.temporaryPassword).length < 12) {
        throw new UatKeycloakError('ACCOUNTS_INVALID', field('temporaryPassword'));
      }
    }
    return { ...account, username: account.username.trim().toLowerCase() };
  });
  const roles = new Set(accounts.map((account) => account.role));
  if (!roles.has('maker') || !roles.has('reviewer')) {
    throw new UatKeycloakError('ACCOUNTS_INVALID', 'both maker and reviewer are required');
  }
  for (const key of ['username', 'email', 'dcUserId']) {
    const values = accounts.map((account) => account[key].toLowerCase());
    if (new Set(values).size !== values.length) {
      throw new UatKeycloakError(
        'ACCOUNTS_INVALID',
        `${key} is duplicated - maker/reviewer must be different accounts`,
      );
    }
  }
  return accounts;
}

export function createKeycloakAdmin({ baseUrl, username, password, fetchImpl = fetch }) {
  let token;
  async function call(path, { method = 'GET', body, rawBody, form, allow404 = false } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined || rawBody !== undefined) headers['content-type'] = 'application/json';
    if (form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      body: rawBody ?? form ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    if (allow404 && response.status === 404) return undefined;
    if (!response.ok) {
      // do not echo the body back - it may contain the values that were sent
      throw new UatKeycloakError('KEYCLOAK_ADMIN_FAILED', `${method} ${path} → ${response.status}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  }
  return {
    call,
    async login() {
      const result = await call('/realms/master/protocol/openid-connect/token', {
        method: 'POST',
        form: new URLSearchParams({
          grant_type: 'password',
          client_id: 'admin-cli',
          username,
          password,
        }),
      });
      token = result.access_token;
    },
  };
}

const REALM_LEVEL_EXCLUDED = new Set([
  'clients',
  'roles',
  'organizations',
  'users',
  'authenticationFlows',
  'requiredActions',
]);

/** test-only: upsert a single client without applying the whole realm */
export const upsertClientForTest = (...args) => upsertClient(...args);

async function upsertClient(admin, realm, desired, scopes) {
  const base = `/admin/realms/${realm}`;
  let [client] = await admin.call(
    `${base}/clients?clientId=${encodeURIComponent(desired.clientId)}`,
  );
  if (!client) {
    await admin.call(`${base}/clients`, { method: 'POST', body: desired });
    [client] = await admin.call(`${base}/clients?clientId=${encodeURIComponent(desired.clientId)}`);
  } else {
    const { protocolMappers: _mappers, ...settings } =
      desired.clientId === UAT_CONSOLE_CLIENT_ID
        ? mergeTenantConsoleRedirects(desired, client)
        : desired;
    await admin.call(`${base}/clients/${client.id}`, {
      method: 'PUT',
      body: { ...client, ...settings, id: client.id },
    });
  }
  if (!client) throw new UatKeycloakError('KEYCLOAK_CLIENT_MISSING', desired.clientId);
  const existingMappers = await admin.call(`${base}/clients/${client.id}/protocol-mappers/models`);
  for (const mapper of desired.protocolMappers ?? []) {
    const current = existingMappers.find((candidate) => candidate.name === mapper.name);
    if (!current) {
      await admin.call(`${base}/clients/${client.id}/protocol-mappers/models`, {
        method: 'POST',
        body: mapper,
      });
    } else {
      await admin.call(`${base}/clients/${client.id}/protocol-mappers/models/${current.id}`, {
        method: 'PUT',
        body: { ...current, ...mapper, id: current.id },
      });
    }
  }
  for (const [kind, names] of [
    ['default-client-scopes', desired.defaultClientScopes ?? []],
    ['optional-client-scopes', desired.optionalClientScopes ?? []],
  ]) {
    for (const name of names) {
      const scope = scopes.find((candidate) => candidate.name === name);
      if (!scope) throw new UatKeycloakError('KEYCLOAK_SCOPE_MISSING', name);
      await admin.call(`${base}/clients/${client.id}/${kind}/${scope.id}`, { method: 'PUT' });
    }
  }
}

export async function applyRealmConfig(admin, rendered) {
  const realm = rendered.realm;
  const base = `/admin/realms/${realm}`;
  const existing = await admin.call(base, { allow404: true });
  let created = false;
  if (!existing) {
    await admin.call('/admin/realms', { method: 'POST', body: rendered });
    created = true;
  } else {
    const flows = await admin.call(`${base}/authentication/flows`);
    for (const flow of rendered.authenticationFlows.filter((candidate) => candidate.topLevel)) {
      if (!flows.some((candidate) => candidate.alias === flow.alias)) {
        // a flow can be created only when the realm is created - an existing realm without this flow must be checked by the operator
        throw new UatKeycloakError('UAT_BROWSER_FLOW_MISSING', flow.alias);
      }
    }
    const settings = Object.fromEntries(
      Object.entries(rendered).filter(([key]) => !REALM_LEVEL_EXCLUDED.has(key)),
    );
    await admin.call(base, { method: 'PUT', body: { ...existing, ...settings } });
    for (const action of rendered.requiredActions) {
      const current = await admin.call(`${base}/authentication/required-actions/${action.alias}`, {
        allow404: true,
      });
      if (!current) throw new UatKeycloakError('REQUIRED_ACTION_MISSING', action.alias);
      await admin.call(`${base}/authentication/required-actions/${action.alias}`, {
        method: 'PUT',
        body: { ...current, enabled: action.enabled, defaultAction: action.defaultAction },
      });
    }
  }

  const scopes = await admin.call(`${base}/client-scopes`);
  for (const client of rendered.clients) await upsertClient(admin, realm, client, scopes);

  // tenant_id/tenant_slug/dc_user_id must be in the user profile, otherwise Keycloak drops the attributes
  // #1125: email is admin-only to edit and lastName is optional (no extra page for a Tenant People invitee)
  const profile = await admin.call(`${base}/users/profile`);
  await admin.call(`${base}/users/profile`, {
    method: 'PUT',
    body: withOwnedIdentityFields({
      ...profile,
      attributes: [
        ...profile.attributes.filter((attribute) => !IDENTITY_ATTRIBUTES.includes(attribute.name)),
        ...IDENTITY_ATTRIBUTES.map((name) => ({
          name,
          displayName: name,
          // AC6 (#599): the user does not see internal attributes on the identity provider page (the claims in the token come from a mapper)
          permissions: { view: ['admin'], edit: ['admin'] },
          multivalued: false,
        })),
      ],
    }),
  });

  // the organization claim needs the tenant_id attribute so the gateway can compare it with the user tenant_id
  const organizationScope = scopes.find(
    (scope) => scope.name === 'organization' && scope.protocol === 'openid-connect',
  );
  const organizationMapper = organizationScope?.protocolMappers?.find(
    (mapper) => mapper.protocolMapper === 'oidc-organization-membership-mapper',
  );
  if (!organizationScope || !organizationMapper) {
    throw new UatKeycloakError('ORGANIZATION_SCOPE_MISSING');
  }
  await admin.call(
    `${base}/client-scopes/${organizationScope.id}/protocol-mappers/models/${organizationMapper.id}`,
    {
      method: 'PUT',
      body: {
        ...organizationMapper,
        config: {
          ...organizationMapper.config,
          addOrganizationAttributes: 'true',
          addOrganizationId: 'true',
          'jsonType.label': 'JSON',
        },
      },
    },
  );

  for (const desired of rendered.organizations) {
    const organizations = await admin.call(`${base}/organizations?max=1000`);
    let organization = organizations.find((candidate) => candidate.alias === desired.alias);
    if (!organization) {
      await admin.call(`${base}/organizations`, { method: 'POST', body: desired });
    } else {
      organization = await admin.call(`${base}/organizations/${organization.id}`);
      if (
        organization.attributes?.tenant_id?.[0] &&
        organization.attributes.tenant_id[0] !== desired.attributes.tenant_id[0]
      ) {
        // never silently bind an existing Organization to another tenant
        throw new UatKeycloakError('ORGANIZATION_TENANT_MISMATCH', desired.alias);
      }
      // #645: Keycloak replaces the whole attribute set - keep the existing ones, do not delete the `dc_mfa_required` the API syncs (ADR-033 item 6)
      await admin.call(`${base}/organizations/${organization.id}`, {
        method: 'PUT',
        body: {
          ...organization,
          ...desired,
          attributes: { ...organization.attributes, ...desired.attributes },
          id: organization.id,
        },
      });
    }
  }
  return { realm, created, realmConfigDigest: realmConfigDigest(rendered) };
}

export async function applyAccounts(admin, { realm, tenantId, tenantSlug, accounts }) {
  const base = `/admin/realms/${realm}`;
  const organizations = await admin.call(`${base}/organizations?max=1000`);
  const organization = organizations.find((candidate) => candidate.alias === tenantSlug);
  if (!organization) throw new UatKeycloakError('ORGANIZATION_MISSING', tenantSlug);
  const results = [];
  for (const account of accounts) {
    const query = new URLSearchParams({ username: account.username, exact: 'true' });
    let [user] = await admin.call(`${base}/users?${query}`);
    const attributes = {
      tenant_id: [tenantId],
      tenant_slug: [tenantSlug],
      dc_user_id: [account.dcUserId],
    };
    let status = 'UPDATED';
    if (!user) {
      if (!account.temporaryPassword) {
        throw new UatKeycloakError(
          'ACCOUNTS_INVALID',
          'a new account must have a temporaryPassword',
        );
      }
      await admin.call(`${base}/users`, {
        method: 'POST',
        body: {
          username: account.username,
          email: account.email,
          firstName: account.firstName,
          lastName: account.lastName,
          enabled: true,
          emailVerified: true,
          attributes,
          // the first time, the password must be changed and TOTP bound before use
          requiredActions: ['UPDATE_PASSWORD', 'CONFIGURE_TOTP'],
        },
      });
      [user] = await admin.call(`${base}/users?${query}`);
      if (!user) throw new UatKeycloakError('KEYCLOAK_USER_MISSING', account.role);
      await admin.call(`${base}/users/${user.id}/reset-password`, {
        method: 'PUT',
        body: { type: 'password', value: account.temporaryPassword, temporary: true },
      });
      status = 'CREATED';
    } else {
      // #685 (#387): a platform identity must not be a tenant member - do not add the tenant attribute/Organization to a platform account
      const mappings = await admin.call(`${base}/users/${user.id}/role-mappings`);
      if (mappings?.clientMappings?.[PLATFORM_API_CLIENT]?.mappings?.length) {
        throw new UatKeycloakError('PLATFORM_IDENTITY_REFUSED', account.role);
      }
      const bound = user.attributes?.dc_user_id?.[0];
      if (bound && bound !== account.dcUserId) {
        // never silently move a Keycloak account to bind to another subject
        throw new UatKeycloakError('ACCOUNT_SUBJECT_MISMATCH', account.role);
      }
      await admin.call(`${base}/users/${user.id}`, {
        method: 'PUT',
        body: {
          ...user,
          email: account.email,
          firstName: account.firstName,
          lastName: account.lastName,
          enabled: true,
          attributes: { ...user.attributes, ...attributes },
        },
      });
    }
    const members = await admin.call(`${base}/organizations/${organization.id}/members?max=1000`);
    if (!members.some((member) => member.id === user.id)) {
      await admin.call(`${base}/organizations/${organization.id}/members`, {
        method: 'POST',
        rawBody: user.id,
      });
    }
    results.push({ role: account.role, keycloakId: user.id, dcUserId: account.dcUserId, status });
  }
  return results;
}

function required(environment, name) {
  const value = environment[name];
  if (!value) throw new UatKeycloakError('ENV_MISSING', name);
  return value;
}

export async function runUatKeycloak(argv = process.argv.slice(2), environment = process.env) {
  const mode = argv.includes('--console-redirects-check')
    ? 'redirect-check'
    : argv.includes('--console-redirects-apply')
      ? 'redirect-apply'
      : argv.includes('--config')
        ? 'config'
        : argv.includes('--users')
          ? 'users'
          : null;
  if (!mode)
    throw new UatKeycloakError(
      'USAGE',
      '--config | --users <accounts.json> | --console-redirects-check | --console-redirects-apply',
    );
  const adminPassword = required(environment, 'KEYCLOAK_ADMIN_PASSWORD');
  assertNotDevCredential('KEYCLOAK_ADMIN_PASSWORD', adminPassword);
  const admin = createKeycloakAdmin({
    baseUrl: required(environment, 'KEYCLOAK_ADMIN_URL').replace(/\/$/, ''),
    username: required(environment, 'KEYCLOAK_ADMIN_USERNAME'),
    password: adminPassword,
  });
  const template = JSON.parse(
    readFileSync(
      resolve(environment.UAT_REALM_TEMPLATE ?? resolve(repositoryRoot, UAT_REALM_TEMPLATE)),
      'utf8',
    ),
  );
  const rendered = renderRealm(template, environment);
  await admin.login();
  if (mode === 'redirect-check' || mode === 'redirect-apply') {
    return reconcileConsoleRedirects(admin, rendered, {
      apply: mode === 'redirect-apply',
      expectedDigest: environment.UAT_CONSOLE_EXPECTED_REDIRECT_DIGEST,
    });
  }
  if (mode === 'config') {
    return { type: 'u1.uat.keycloak', mode, ...(await applyRealmConfig(admin, rendered)) };
  }
  const file = argv[argv.indexOf('--users') + 1];
  if (!file || file.startsWith('--'))
    throw new UatKeycloakError('USAGE', '--users <accounts.json>');
  const accounts = validateAccounts(JSON.parse(readFileSync(file, 'utf8')));
  const results = await applyAccounts(admin, {
    realm: rendered.realm,
    tenantId: environment.UAT_TENANT_ID,
    tenantSlug: environment.UAT_TENANT_SLUG,
    accounts,
  });
  return { type: 'u1.uat.keycloak', mode, realm: rendered.realm, accounts: results };
}

const invokedUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedUrl === import.meta.url) {
  runUatKeycloak()
    .then((summary) => process.stdout.write(`${JSON.stringify(summary)}\n`))
    .catch((error) => {
      process.stderr.write(
        `${JSON.stringify({ type: 'u1.uat.keycloak', status: 'FAIL', code: error.code ?? 'UNEXPECTED', message: error.message })}\n`,
      );
      process.exitCode = 1;
    });
}
