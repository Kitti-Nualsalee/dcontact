/**
 * #1108 setup code from the Workspace QR (option A, owner-confirmed 2 Dec 2026).
 * Mirrors `apps/workspace/src/devices/mobile-setup.ts`. It holds addresses and a username, never a secret.
 */
export interface MobileSetup {
  apiUrl: string;
  oidcIssuer: string;
  oidcClientId: string;
  username: string;
}

export type SetupResult = { ok: true; setup: MobileSetup } | { ok: false; reason: SetupError };
export type SetupError = 'NOT_DPHONE' | 'VERSION' | 'INVALID' | 'INSECURE';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https only; plain http is accepted for a loopback dev server when `allowInsecureLoopback` */
export function serverUrl(
  value: unknown,
  allowInsecureLoopback: boolean,
): string | 'INSECURE' | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (url.protocol === 'http:') {
    if (!allowInsecureLoopback || !LOOPBACK.has(url.hostname)) return 'INSECURE';
  } else if (url.protocol !== 'https:') return undefined;
  return url.href.replace(/\/$/, '');
}

export function parseSetupCode(text: string, allowInsecureLoopback: boolean): SetupResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'NOT_DPHONE' };
  }
  if (typeof value !== 'object' || value === null) return { ok: false, reason: 'NOT_DPHONE' };
  const code = value as Record<string, unknown>;
  if (code.t !== 'dphone-setup') return { ok: false, reason: 'NOT_DPHONE' };
  if (code.v !== 1) return { ok: false, reason: 'VERSION' };
  const apiUrl = serverUrl(code.api, allowInsecureLoopback);
  const oidcIssuer = serverUrl(code.iss, allowInsecureLoopback);
  if (apiUrl === 'INSECURE' || oidcIssuer === 'INSECURE') return { ok: false, reason: 'INSECURE' };
  const clientOk = typeof code.cid === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(code.cid);
  // shown on the confirm screen: no whitespace, control or bidi/format characters that could fake the text
  const userOk = typeof code.u === 'string' && /^[^\s\p{C}]{1,128}$/u.test(code.u);
  if (!apiUrl || !oidcIssuer || !clientOk || !userOk) return { ok: false, reason: 'INVALID' };
  return {
    ok: true,
    setup: {
      apiUrl,
      oidcIssuer,
      oidcClientId: code.cid as string,
      username: code.u as string,
    },
  };
}

/** the two hosts the Agent has to recognise before signing in: where the line connects and where the password goes */
export function setupHosts(setup: MobileSetup): { api: string; signIn: string } {
  return { api: new URL(setup.apiUrl).host, signIn: new URL(setup.oidcIssuer).host };
}

export function hubUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/api/v1/voice-devices/socket`;
  return url.href;
}
