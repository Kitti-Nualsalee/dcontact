import { parseWorkspaceRoute } from './workspace-location.js';
import { InMemoryWebStorage, WebStorageStateStore, type UserManagerSettings } from 'oidc-client-ts';

export interface OidcSettingsInput {
  issuer: string;
  clientId: string;
  origin: string;
  tenantAlias: string;
  stateStorage: Storage;
}

export function workspaceIdentityKey(
  profile: unknown,
  issuer: string,
  tenantAlias: string,
): string | undefined {
  if (!profile || typeof profile !== 'object') return;
  const claims = profile as Record<string, unknown>;
  if (claims.iss !== issuer) return;
  if (claims.tenant_slug !== tenantAlias) return;
  const fields = [claims.iss, claims.tenant_id, claims.dc_user_id, claims.sub];
  if (!fields.every((field) => typeof field === 'string' && field.length > 0)) return;
  return JSON.stringify(fields);
}

export function resolveTenantAlias(location: URL): string {
  const queryAlias = location.searchParams.get('tenant')?.trim();
  if (queryAlias) return queryAlias;

  const [subdomain] = location.hostname.split('.');
  if (subdomain && location.hostname.includes('.') && subdomain !== 'www') return subdomain;
  throw new Error('tenant alias is required');
}

export type AuthorizedWorkspaceView = 'agent' | 'supervisor' | 'chat' | 'phone' | 'forbidden';

/** #1164 (ADR-040): a Phone-only employee has `phone.use` and none of the contact-center roles */
export function phoneOnlyRoles(roles: readonly string[]): boolean {
  return (
    roles.includes('phone.use') &&
    !roles.includes('agent') &&
    !roles.includes('supervisor') &&
    !roles.includes('admin')
  );
}

export function resolveAuthorizedWorkspaceView(
  location: URL,
  profile: unknown,
  accessToken?: string,
): AuthorizedWorkspaceView {
  // #1158 U2: the v3 routes (`#/chat`, `#/team/live`) and the links from before read the same way
  const route = parseWorkspaceRoute(location);
  const roles =
    accessToken === undefined ? readRealmRoles(profile) : accessTokenRealmRoles(accessToken);
  // #1164: a Phone-only employee sees Phone only, whatever the route says
  if (phoneOnlyRoles(roles)) return 'phone';
  if (route.panel === 'chat' && route.view !== 'supervisor') return 'chat';
  if (route.view !== 'supervisor') return 'agent';

  return roles.includes('supervisor') || roles.includes('admin') ? 'supervisor' : 'forbidden';
}

function readRealmRoles(profile: unknown): string[] {
  if (!profile || typeof profile !== 'object') return [];
  const realmAccess = (profile as { realm_access?: unknown }).realm_access;
  if (!realmAccess || typeof realmAccess !== 'object') return [];
  const roles = (realmAccess as { roles?: unknown }).roles;
  return Array.isArray(roles) && roles.every((role) => typeof role === 'string') ? roles : [];
}

export function createOidcSettings(input: OidcSettingsInput): UserManagerSettings {
  const redirectUrl = new URL('/', input.origin);
  redirectUrl.searchParams.set('tenant', input.tenantAlias);
  const redirectUri = redirectUrl.toString();
  return {
    authority: input.issuer,
    client_id: input.clientId,
    redirect_uri: redirectUri,
    popup_redirect_uri: redirectUri,
    post_logout_redirect_uri: redirectUri,
    response_type: 'code',
    scope: `openid profile email roles organization:${input.tenantAlias}`,
    disablePKCE: false,
    automaticSilentRenew: true,
    monitorSession: true,
    // R1 (#593): the realm cookies were renamed to DC_* — the session-management iframe must be the one reading the new name
    // (the IdP's old iframe reads the old name hard-coded and cannot be overridden by the theme)
    metadataSeed: {
      check_session_iframe: `${input.issuer.replace(/\/+$/, '')}/dc-account/login-status-iframe.html`,
    },
    stateStore: new WebStorageStateStore({
      store: input.stateStorage,
      prefix: 'dcontact.oidc.state.',
    }),
    userStore: new WebStorageStateStore({
      store: new InMemoryWebStorage(),
      prefix: 'dcontact.oidc.user.',
    }),
  };
}

/** URL Keycloak redirects back to: has `state` and `code` (success) or `error` (rejected) */
export function isOidcCallback(location: URL): boolean {
  return (
    location.searchParams.has('state') &&
    (location.searchParams.has('code') || location.searchParams.has('error'))
  );
}

const SIGNED_OUT_KEY = 'dcontact.workspace.signedOut';
const SILENT_ATTEMPT_KEY = 'dcontact.workspace.silentRestore';

/**
 * #1158 (ADR-041): tokens live in memory, so every document load restores SSO with a top-level prompt=none
 * instead of showing a sign-in card. Not on a callback (it finishes its own flow), not after the user signed out
 * themselves, and not inside a frame (the identity provider refuses to be framed).
 */
export function shouldRestoreWorkspaceSession(
  location: URL,
  storage: Storage,
  framed: boolean,
): boolean {
  return !framed && !isOidcCallback(location) && storage.getItem(SIGNED_OUT_KEY) !== '1';
}

/**
 * marks the round trip and keeps the page to return to: a rejected answer (login_required) comes back to the bare
 * `redirect_uri`, so the mark is how the page knows to show the sign-in card (not a failure) and where it was
 */
export function rememberSilentRestore(storage: Storage, destination: string): void {
  storage.setItem(SILENT_ATTEMPT_KEY, destination);
}

/** the remembered page once after a silent restore; the mark is removed so the next load tries again */
export function consumeSilentRestore(storage: Storage): string | undefined {
  const destination = storage.getItem(SILENT_ATTEMPT_KEY);
  storage.removeItem(SILENT_ATTEMPT_KEY);
  return destination?.startsWith('/') && !destination.startsWith('//') ? destination : undefined;
}

export function rememberWorkspaceSignOut(storage: Storage): void {
  storage.setItem(SIGNED_OUT_KEY, '1');
}

/** the user asks to sign in again: later loads restore silently once more */
export function clearWorkspaceSignOut(storage: Storage): void {
  storage.removeItem(SIGNED_OUT_KEY);
}

/** #684: the OIDC state returns the destination only for the same origin/tenant; OAuth parameters are not taken back into history */
export function workspaceReturnUrl(location: URL): string {
  const clean = new URL(location.href);
  for (const key of ['code', 'state', 'session_state', 'iss', 'error', 'error_description']) {
    clean.searchParams.delete(key);
  }
  return `${clean.pathname}${clean.search}${clean.hash}`;
}

export function workspaceCallbackUrl(callback: URL, state: unknown): string {
  if (typeof state === 'string' && state.startsWith('/') && !state.startsWith('//')) {
    try {
      const destination = new URL(state, callback.origin);
      if (
        destination.origin === callback.origin &&
        destination.searchParams.get('tenant') === callback.searchParams.get('tenant')
      ) {
        return workspaceReturnUrl(destination);
      }
    } catch {
      /* use the callback verified below */
    }
  }
  return workspaceReturnUrl(callback);
}

/** the role shown in the UI comes from the access token, same as the Gateway; the API always checks the signature/permissions itself */
export function accessTokenRealmRoles(accessToken: string): string[] {
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return [];
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
    return readRealmRoles(claims);
  } catch {
    return [];
  }
}
