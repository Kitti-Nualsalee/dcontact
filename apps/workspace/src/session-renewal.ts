import { ErrorResponse, type User, type UserManager } from 'oidc-client-ts';

/** #1187 U7.3: signs in again in a popup so the SSO session starts over, without touching the work in hand */
export type RenewSession = (returnUrl: string) => Promise<User>;

/** the identity provider started the session over but this page did not get the new sign-in */
export class RenewalIncomplete extends Error {}

type RenewalManager = Pick<
  UserManager,
  'signinPopup' | 'signinSilent' | 'getUser' | 'startSilentRenew' | 'stopSilentRenew'
>;

/** `prompt=login`: the identity provider extends a session only after the credentials were given again */
export function renewInPopup(manager: RenewalManager): RenewSession {
  return async (returnUrl) => {
    // a refresh with the old token while the popup replaces it would be refused and stop the work in hand
    manager.stopSilentRenew();
    try {
      return await manager.signinPopup({
        prompt: 'login',
        popupAbortOnClose: true,
        nonce: crypto.randomUUID(),
        state: returnUrl,
      });
    } catch (error) {
      // the credentials may have been accepted before the popup went away: then the old sign-in is already spent
      if ((await manager.getUser())?.refresh_token)
        await manager.signinSilent().catch((refused: unknown) => {
          if (refused instanceof ErrorResponse) throw new RenewalIncomplete();
        });
      throw error;
    } finally {
      manager.startSilentRenew();
    }
  };
}
