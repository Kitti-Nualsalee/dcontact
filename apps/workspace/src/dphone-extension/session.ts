/**
 * Sign-in of the extension as a device of its own (ADR-039 item 4, #1186): Authorization Code + PKCE in a window of
 * Chrome (`chrome.identity`). It never takes a token from Workspace.
 *
 * The tokens live in `chrome.storage.session`: in memory, only for pages of the extension, gone with Chrome. A
 * sessionStorage would be on disk. After that the phone signs in without a page from the SSO session of the browser.
 *
 * Keycloak rotates refresh tokens and detects reuse, so callers share one refresh. A session it refuses during a call
 * must not cut the call (ADR-026 item 4): the caller is told to try again later.
 */
import {
  ErrorResponse,
  UserManager,
  WebStorageStateStore,
  type AsyncStorage,
  type IWindow,
  type INavigator,
  type NavigateParams,
  type User,
} from 'oidc-client-ts';

/** opens the address and gives the one Keycloak sends the browser back to; undefined when that needs the user */
export type AuthFlow = (url: string, interactive: boolean) => Promise<string | undefined>;

/** `chrome.storage.session`; values are strings here */
export interface MemoryArea {
  get(key: string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, string>): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface SessionUser {
  id: string;
  name: string;
}

export class SessionUnavailableError extends Error {
  constructor() {
    super('SESSION_UNAVAILABLE');
  }
}

export interface ExtensionSessionOptions {
  issuer: string;
  clientId: string;
  redirectUri: string;
  flow: AuthFlow;
  storage: MemoryArea;
  /** a call is up */
  busy(): boolean;
  onUser(user: SessionUser | undefined): void;
  onAccessToken(accessToken: string): void;
}

const RETRY_MS = 30_000;
const SIGNED_OUT = 'dphone.signed-out';

function asyncStorage(area: MemoryArea): AsyncStorage {
  const keys = async () => Object.keys(await area.get(null));
  return {
    get length() {
      return keys().then((all) => all.length);
    },
    key: async (index) => (await keys())[index] ?? null,
    getItem: async (key) => {
      const value = (await area.get(key))[key];
      return typeof value === 'string' ? value : null;
    },
    setItem: (key, value) => area.set({ [key]: value }),
    removeItem: (key) => area.remove(key),
    clear: () => area.clear(),
  };
}

function navigator(flow: AuthFlow, interactive: boolean): INavigator {
  return {
    prepare: async (): Promise<IWindow> => ({
      navigate: async ({ url }: NavigateParams) => {
        const answer = await flow(url, interactive);
        if (!answer) throw new Error('sign-in was not completed');
        return { url: answer };
      },
      close: () => undefined,
    }),
    callback: async () => undefined,
  };
}

const named = (user: User): SessionUser => ({
  id: user.profile.sub,
  name: user.profile.name ?? user.profile.preferred_username ?? '',
});

export class ExtensionSession {
  private readonly manager: UserManager;
  private refreshing: Promise<string | undefined> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;

  private signedOut = false;

  constructor(private readonly options: ExtensionSessionOptions) {
    const store = () =>
      new WebStorageStateStore({ prefix: 'dphone.', store: asyncStorage(options.storage) });
    this.manager = new UserManager(
      {
        authority: options.issuer,
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        popup_redirect_uri: options.redirectUri,
        silent_redirect_uri: options.redirectUri,
        scope: 'openid',
        userStore: store(),
        stateStore: store(),
        // this class refreshes, so that two refreshes never use the same token
        automaticSilentRenew: false,
        monitorSession: false,
        accessTokenExpiringNotificationTimeInSeconds: 60,
      },
      undefined,
      navigator(options.flow, true),
      navigator(options.flow, false),
    );
    this.manager.events.addAccessTokenExpiring(() => this.renew());
  }

  /** who is signed in after the page loads: from this tab, or else from the SSO session of the browser */
  async restore(): Promise<SessionUser | undefined> {
    // a page opened after signing out must not sign in again by itself
    if ((await this.options.storage.get(SIGNED_OUT))[SIGNED_OUT]) return undefined;
    const stored = await this.manager.getUser().catch(() => null);
    const user = stored ?? (await this.silent());
    if (user) this.options.onUser(named(user));
    return user ? named(user) : undefined;
  }

  async signIn(): Promise<void> {
    const user = await this.manager.signinPopup();
    this.signedOut = false;
    await this.options.storage.remove(SIGNED_OUT);
    this.options.onUser(named(user));
    this.options.onAccessToken(user.access_token);
  }

  /** undefined = nobody is signed in; rejects when a token cannot be had right now */
  async accessToken(options: { force?: boolean } = {}): Promise<string | undefined> {
    const user = await this.manager.getUser();
    if (!user) return undefined;
    if (!options.force && (user.expires_in ?? 0) > 30) return user.access_token;
    this.refreshing ??= this.refresh(user).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async signOut(): Promise<void> {
    this.signedOut = true;
    clearTimeout(this.retry);
    await this.options.storage.set({ [SIGNED_OUT]: '1' });
    // the refresh under way would store its new token after this
    await this.refreshing?.catch(() => undefined);
    await this.manager.revokeTokens(['refresh_token']).catch(() => undefined);
    await this.manager.removeUser();
    this.options.onUser(undefined);
  }

  private renew(): void {
    void this.accessToken({ force: true }).catch(() => undefined);
  }

  private async refresh(user: User): Promise<string | undefined> {
    try {
      return this.renewed(await this.manager.signinSilent());
    } catch (error) {
      // offline, or Keycloak itself is in trouble: that says nothing about the session
      if (!(error instanceof ErrorResponse) || error.error !== 'invalid_grant')
        return this.stillValid(user);
    }
    // Keycloak refused the refresh token: the session is over, or it started over elsewhere and the browser has it
    const { sub } = user.profile;
    if (!this.signedOut) {
      const again = await this.silent();
      // the browser may have changed hands: never swap the user of a running phone without asking
      if (again?.profile.sub === sub) return this.renewed(again);
      // and what that sign-in stored is not for this phone
      await this.manager.storeUser(this.options.busy() ? user : null);
    }
    if (this.options.busy()) return this.stillValid(user);
    await this.manager.removeUser();
    if (!this.signedOut) this.options.onUser(undefined);
    return undefined;
  }

  private renewed(user: User | null): string {
    if (!user) throw new SessionUnavailableError();
    if (!this.signedOut) this.options.onAccessToken(user.access_token);
    return user.access_token;
  }

  /** not renewed: tried again soon, also when nobody asks */
  private stillValid(user: User): string {
    clearTimeout(this.retry);
    if (!this.signedOut) this.retry = setTimeout(() => this.renew(), RETRY_MS);
    if ((user.expires_in ?? 0) > 0) return user.access_token;
    throw new SessionUnavailableError();
  }

  /** signs in without a page when the browser has an SSO session */
  private async silent(): Promise<User | null> {
    await this.manager.removeUser();
    return this.manager.signinSilent().catch(() => null);
  }
}
