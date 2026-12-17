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
  InMemoryWebStorage,
  UserManager,
  WebStorageStateStore,
  type AsyncStorage,
  type IWindow,
  type INavigator,
  type NavigateParams,
  type User,
} from 'oidc-client-ts';

/**
 * opens the address and gives the one Keycloak sends the browser back to; undefined when the user is needed (silent) or
 * closed the window (interactive); rejects when it could not be opened
 */
export type AuthFlow = (url: string, interactive: boolean) => Promise<string | undefined>;

/** an area of `chrome.storage`; values are strings here */
export interface StorageArea {
  get(key: string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, string>): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface SessionUser {
  id: string;
  name: string;
  /** false = a Phone line only; the server decides, this only chooses what the page says */
  agent: boolean;
}

export class SignInCancelledError extends Error {
  constructor() {
    super('SIGN_IN_CANCELLED');
  }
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
  storage: StorageArea;
  /** `chrome.storage.local`: only remembers that the user signed out, so that a new Chrome does not sign in again */
  preferences: StorageArea;
  /** a call is up */
  busy(): boolean;
  /** `expired`: the session ended by itself, the user did not sign out */
  onUser(user: SessionUser | undefined, expired?: boolean): void;
  onAccessToken(accessToken: string): void;
}

const RETRY_MS = 30_000;
const SIGNED_OUT = 'dphone.signed-out';
/** the refresh token or the client is refused; anything else Keycloak answers is trouble of its own */
const ENDED = ['invalid_grant', 'invalid_client', 'unauthorized_client'];

function asyncStorage(area: StorageArea): AsyncStorage {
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
        if (!answer) throw new SignInCancelledError();
        return { url: answer };
      },
      close: () => undefined,
    }),
    callback: async () => undefined,
  };
}

function holdsAgentRole(accessToken: string): boolean {
  try {
    const payload = (accessToken.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const { roles } = (JSON.parse(atob(payload)) as { realm_access: { roles: unknown } })
      .realm_access;
    return Array.isArray(roles) ? roles.includes('agent') : true;
  } catch {
    return true;
  }
}

const named = (user: User): SessionUser => ({
  id: user.profile.sub,
  name: user.profile.name ?? user.profile.preferred_username ?? '',
  agent: holdsAgentRole(user.access_token),
});

export class ExtensionSession {
  private readonly manager: UserManager;
  /** asks the browser who is signed in, without touching the user of this phone */
  private readonly probe: UserManager;
  private refreshing: Promise<string | undefined> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private signedOut = false;

  constructor(private readonly options: ExtensionSessionOptions) {
    const create = (store: () => WebStorageStateStore) =>
      new UserManager(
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
    this.manager = create(
      () => new WebStorageStateStore({ prefix: 'dphone.', store: asyncStorage(options.storage) }),
    );
    this.probe = create(() => new WebStorageStateStore({ store: new InMemoryWebStorage() }));
    this.manager.events.addAccessTokenExpiring(() => this.renew());
  }

  /** who is signed in after the page loads: from before, or else from the SSO session of the browser */
  async restore(): Promise<SessionUser | undefined> {
    if ((await this.options.preferences.get(SIGNED_OUT))[SIGNED_OUT]) return undefined;
    let user = await this.manager.getUser().catch(() => null);
    if (!user) {
      user = await this.fromBrowser();
      if (user) await this.adopt(user);
    }
    if (!user) return undefined;
    this.options.onUser(named(user));
    return named(user);
  }

  async signIn(): Promise<void> {
    const user = await this.manager.signinPopup();
    this.signedOut = false;
    await this.options.preferences.remove(SIGNED_OUT);
    this.options.onUser(named(user));
    this.options.onAccessToken(user.access_token);
  }

  /** undefined = nobody is signed in; rejects when a token cannot be had right now */
  async accessToken(options: { force?: boolean } = {}): Promise<string | undefined> {
    if (this.refreshing) return this.refreshing;
    const user = await this.manager.getUser();
    if (this.refreshing) return this.refreshing;
    if (!user) return undefined;
    if (!options.force && (user.expires_in ?? 0) > 30) return user.access_token;
    this.refreshing = this.refresh(user).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async signOut(): Promise<void> {
    this.signedOut = true;
    clearTimeout(this.retry);
    await this.options.preferences.set({ [SIGNED_OUT]: '1' });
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
      const renewed = await this.manager.signinSilent();
      if (!renewed) throw new SessionUnavailableError();
      return this.renewed(renewed);
    } catch (error) {
      // offline, or Keycloak itself is in trouble: that says nothing about the session
      if (!(error instanceof ErrorResponse) || !ENDED.includes(error.error ?? ''))
        return this.stillValid(user);
    }
    if (this.signedOut) return undefined;
    // the session is over here, but the browser may have a new one
    let again: User | null;
    try {
      again = await this.fromBrowser();
    } catch {
      return this.stillValid(user);
    }
    if (again && again.profile.sub === user.profile.sub) {
      await this.adopt(again);
      return this.renewed(again);
    }
    // the browser changed hands: never swap the user of a running phone without asking
    if (again) await this.probe.revokeTokens(['refresh_token']).catch(() => undefined);
    await this.probe.removeUser();
    if (this.options.busy()) return this.stillValid(user);
    await this.manager.removeUser();
    if (!this.signedOut) this.options.onUser(undefined, true);
    return undefined;
  }

  private renewed(user: User): string {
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

  /** the caller clears the probe. null = the browser has no SSO session; rejects when that could not be found out */
  private async fromBrowser(): Promise<User | null> {
    try {
      return await this.probe.signinSilent();
    } catch (error) {
      if (error instanceof ErrorResponse || error instanceof SignInCancelledError) return null;
      throw error;
    }
  }

  private async adopt(user: User): Promise<void> {
    await this.probe.removeUser();
    await this.manager.storeUser(user);
    // and its expiry timers
    await this.manager.events.load(user, false);
  }
}
