/**
 * Browser half of sign-in (#1108): Authorization Code + PKCE in a Chrome Custom Tab with the app's private-use
 * redirect scheme (RFC 8252). `expo-auth-session` checks `state`; the code exchange happens in `session.ts`.
 * The username from the setup QR is only a `login_hint`: the Agent still types the password at Keycloak.
 */
import * as AuthSession from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import type { MobileSession } from './session';
import type { MobileSetup } from './setup-code';

WebBrowser.maybeCompleteAuthSession();

export const REDIRECT_SCHEME = 'app.dcontact.dphone';
export const REDIRECT_URI = `${REDIRECT_SCHEME}:/oauth`;

export type SignInResult = 'ok' | 'cancelled' | 'failed';

export async function signIn(session: MobileSession, setup: MobileSetup): Promise<SignInResult> {
  const endpoints = await session.discover();
  const request = new AuthSession.AuthRequest({
    clientId: setup.oidcClientId,
    redirectUri: REDIRECT_URI,
    responseType: AuthSession.ResponseType.Code,
    scopes: ['openid'],
    usePKCE: true,
    extraParams: { login_hint: setup.username },
  });
  const result = await request.promptAsync({ authorizationEndpoint: endpoints.authorization });
  if (result.type === 'cancel' || result.type === 'dismiss') return 'cancelled';
  if (result.type !== 'success' || !request.codeVerifier) return 'failed';
  const code = result.params.code;
  if (!code) return 'failed';
  await session.completeLogin({
    code,
    codeVerifier: request.codeVerifier,
    redirectUri: REDIRECT_URI,
  });
  return 'ok';
}
