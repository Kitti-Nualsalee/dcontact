/**
 * Where D-Phone desktop connects (#1106). Read once at start.
 *
 * Order: environment (`DPHONE_API_URL`, `DPHONE_OIDC_ISSUER`, `DPHONE_OIDC_CLIENT_ID`), then `config.json` in the
 * app's user data folder, then the dev stack defaults (unpackaged runs only). A packaged app without a config
 * shows the "not configured" screen instead of guessing a server.
 */
import { DEVICE_SOCKET_PATH } from '@d-contact/device-protocol/protocol';

const DEV_DEFAULTS = {
  apiUrl: 'http://localhost:3000',
  oidcIssuer: 'http://localhost:8081/realms/dcontact',
  oidcClientId: 'dphone-desktop',
} as const;

export interface DesktopConfig {
  apiUrl: string;
  oidcIssuer: string;
  oidcClientId: string;
}

export type ConfigResult =
  { ok: true; config: DesktopConfig } | { ok: false; reason: 'MISSING' | 'INVALID' };

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https only, except a loopback dev server; no credentials, query or fragment */
export function serverUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  const secure = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (!secure && !loopback) return;
  if (url.username || url.password || url.search || url.hash) return;
  return url.href.replace(/\/$/, '');
}

function clientId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value) ? value : undefined;
}

export function resolveConfig(
  env: Record<string, string | undefined>,
  file: unknown,
  packaged: boolean,
): ConfigResult {
  const fromFile =
    typeof file === 'object' && file !== null ? (file as Record<string, unknown>) : {};
  const pick = (envKey: string, fileKey: string, fallback: string) =>
    env[envKey] ?? fromFile[fileKey] ?? (packaged ? undefined : fallback);
  const raw = {
    apiUrl: pick('DPHONE_API_URL', 'apiUrl', DEV_DEFAULTS.apiUrl),
    oidcIssuer: pick('DPHONE_OIDC_ISSUER', 'oidcIssuer', DEV_DEFAULTS.oidcIssuer),
    oidcClientId: pick('DPHONE_OIDC_CLIENT_ID', 'oidcClientId', DEV_DEFAULTS.oidcClientId),
  };
  if (raw.apiUrl === undefined || raw.oidcIssuer === undefined || raw.oidcClientId === undefined)
    return { ok: false, reason: 'MISSING' };
  const apiUrl = serverUrl(raw.apiUrl);
  const oidcIssuer = serverUrl(raw.oidcIssuer);
  const oidcClientId = clientId(raw.oidcClientId);
  if (!apiUrl || !oidcIssuer || !oidcClientId) return { ok: false, reason: 'INVALID' };
  return { ok: true, config: { apiUrl, oidcIssuer, oidcClientId } };
}

export function hubUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}${DEVICE_SOCKET_PATH}`;
  return url.href;
}
