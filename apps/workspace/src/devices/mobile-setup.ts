/**
 * #1108 setup code for D-Phone on a phone (ADR-039, QR option A owner-confirmed 2 Dec 2026).
 *
 * The QR carries only where to sign in and who is signing in. It holds no token or secret: the phone still signs in
 * through Keycloak with the Agent's own password. The format is mirrored by `apps/dphone-mobile/src/setup-code.ts`.
 */
import qrcode from 'qrcode-generator';

export const MOBILE_SETUP_TYPE = 'dphone-setup';
export const MOBILE_SETUP_VERSION = 1;

export interface MobileSetup {
  apiUrl: string;
  oidcIssuer: string;
  oidcClientId: string;
  username: string;
}

export function encodeMobileSetup(setup: MobileSetup): string {
  return JSON.stringify({
    t: MOBILE_SETUP_TYPE,
    v: MOBILE_SETUP_VERSION,
    api: setup.apiUrl,
    iss: setup.oidcIssuer,
    cid: setup.oidcClientId,
    u: setup.username,
  });
}

/** the QR as a module matrix (true = dark), error correction M */
export function qrModules(text: string): boolean[][] {
  const code = qrcode(0, 'M');
  code.addData(text, 'Byte');
  code.make();
  const size = code.getModuleCount();
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, column) => code.isDark(row, column)),
  );
}

/**
 * builds the setup from the Workspace's own configuration; `undefined` hides the QR.
 * `VITE_DPHONE_MOBILE_*` override the addresses when a phone reaches the servers differently from this browser.
 */
export function mobileSetupFrom(input: {
  apiUrl: string | undefined;
  oidcIssuer: string | undefined;
  oidcClientId: string | undefined;
  username: string | undefined;
}): MobileSetup | undefined {
  const { apiUrl, oidcIssuer, oidcClientId, username } = input;
  if (!apiUrl || !oidcIssuer || !oidcClientId || !username) return undefined;
  for (const value of [apiUrl, oidcIssuer]) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    } catch {
      return undefined;
    }
  }
  return { apiUrl, oidcIssuer, oidcClientId, username };
}
