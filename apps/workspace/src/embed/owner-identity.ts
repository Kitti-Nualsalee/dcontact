import type { OwnerIdentity } from './owner-connection.js';

/**
 * #1340: the host a dphone owner window serves, kept for the life of the tab (sessionStorage is per tab and per origin and
 * survives a reload). A reloaded owner window has lost `window.opener` (the iframe that opened it was replaced when the
 * CRM page reloaded) and needs this to start again. It is only a hint: the origin must still be in the allowlist the
 * server rendered into this page, and the server re-checks it on every lease request and every attach.
 */
const KEY = 'dphone-embed:owner';

export function readOwnerIdentity(
  storage: () => Pick<Storage, 'getItem'>,
  config: { tenant: string; allowedHostOrigins: readonly string[] },
): OwnerIdentity | null {
  try {
    const raw = storage().getItem(KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const { tenant, hostOrigin } = value as Record<string, unknown>;
    if (
      typeof tenant !== 'string' ||
      typeof hostOrigin !== 'string' ||
      tenant !== config.tenant ||
      !config.allowedHostOrigins.includes(hostOrigin)
    )
      return null;
    return { tenant, hostOrigin };
  } catch {
    return null;
  }
}

export function rememberOwnerIdentity(
  storage: () => Pick<Storage, 'setItem'>,
  identity: OwnerIdentity,
): void {
  try {
    storage().setItem(
      KEY,
      JSON.stringify({ tenant: identity.tenant, hostOrigin: identity.hostOrigin }),
    );
  } catch {
    // a page without storage simply cannot restart on its own
  }
}
