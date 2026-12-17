/**
 * Keycloak session of D-Phone mobile (#1108). Same rules as the desktop session (`apps/dphone-desktop/src/main/oidc.ts`):
 * - refresh tokens rotate and Keycloak detects reuse, so concurrent callers share one refresh and each new token is
 *   stored before it is used
 * - no network or a down identity provider is not a sign-out: `accessToken()` rejects with UNAVAILABLE and the
 *   device client retries
 * - an answer that arrives after sign-out is thrown away
 * - a refresh token Keycloak refuses during a call must not cut the call (ADR-039, ADR-026 item 4, #1187): the user
 *   stays until the call is over, then the app signs out and shows the sign-in page
 *
 * Unlike the desktop, the phone does not try `prompt=none` after such a call: Android can only ask the browser by
 * opening a Custom Tab over the app, which is no more silent than the sign-in page.
 *
 * The browser part (PKCE in a Custom Tab) lives in `auth.ts`; this file only exchanges and refreshes tokens, so it
 * has no React Native dependency and runs under the Node test runner.
 */
export interface TokenStore {
  load(): string | undefined;
  save(refreshToken: string | undefined): void;
}

export interface SessionUser {
  name: string;
  username: string;
  /**
   * the realm role `agent`: customer work (the work card, the work tab). A `phone.use` user who is not an Agent only
   * gets the Phone line (#1112). A token without realm roles counts as an Agent, as before.
   */
  agent: boolean;
}

export interface Endpoints {
  authorization: string;
  token: string;
  revocation?: string;
}

export class SessionError extends Error {
  constructor(readonly code: 'DISCOVERY' | 'TOKEN' | 'UNAVAILABLE') {
    super(`session ${code}`);
  }
}

export interface MobileSessionOptions {
  issuer: string;
  clientId: string;
  fetch: typeof fetch;
  store: TokenStore;
  onSession?(user: SessionUser | undefined): void;
  onAccessToken?(accessToken: string): void;
  /** the session was lost during a call: tell the user, who stays signed in until the call is over */
  onLostDuringCall?(): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  /** decodes base64url; injected because React Native has no Buffer */
  decodeBase64Url?: (value: string) => string;
}

function defaultDecode(value: string): string {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  return decodeURIComponent(
    Array.from(globalThis.atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')))
      .map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`)
      .join(''),
  );
}

/** display claims only: the server verifies the token */
export function displayClaims(
  accessToken: string,
  decode: (value: string) => string = defaultDecode,
): SessionUser | undefined {
  const payload = accessToken.split('.')[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(decode(payload)) as Record<string, unknown>;
    const username = typeof claims.preferred_username === 'string' ? claims.preferred_username : '';
    const name = typeof claims.name === 'string' && claims.name ? claims.name : username;
    const roles = (claims.realm_access as { roles?: unknown } | undefined)?.roles;
    const agent = Array.isArray(roles) ? roles.includes('agent') : true;
    return { name, username, agent };
  } catch {
    return undefined;
  }
}

/**
 * Keycloak's `error_description` for an account disabled in Keycloak itself; that ends the session and its call at once.
 * D-Contact's own "disable account" also removes the Keycloak sessions, so it reads like any ended session here; the
 * server deals with the calls: it refuses to disable an Agent in a customer call and hangs up Phone calls (#1176).
 */
const ACCOUNT_DISABLED = 'User disabled';

export class MobileSession {
  private endpoints: Endpoints | undefined;
  private tokens: { accessToken: string; expiresAt: number } | undefined;
  private refreshing: Promise<string | undefined> | undefined;
  private refreshTimer: { cancel(): void } | undefined;
  /** Keycloak refused the refresh token during a call that is still up */
  private lost = false;
  private callUp = false;
  private generation = 0;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => { cancel(): void };

  constructor(private readonly options: MobileSessionOptions) {
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        return { cancel: () => clearTimeout(handle) };
      });
  }

  user(): SessionUser | undefined {
    return this.tokens
      ? displayClaims(this.tokens.accessToken, this.options.decodeBase64Url)
      : undefined;
  }

  async discover(): Promise<Endpoints> {
    if (this.endpoints) return this.endpoints;
    const response = await this.options
      .fetch(`${this.options.issuer}/.well-known/openid-configuration`)
      .catch(() => undefined);
    const body = response?.ok
      ? ((await response.json().catch(() => undefined)) as Record<string, unknown> | undefined)
      : undefined;
    const origin = new URL(this.options.issuer).origin;
    const sameOrigin = (value: unknown): value is string => {
      if (typeof value !== 'string') return false;
      try {
        return new URL(value).origin === origin;
      } catch {
        return false;
      }
    };
    if (!body || !sameOrigin(body.authorization_endpoint) || !sameOrigin(body.token_endpoint))
      throw new SessionError('DISCOVERY');
    this.endpoints = {
      authorization: body.authorization_endpoint,
      token: body.token_endpoint,
      ...(sameOrigin(body.revocation_endpoint) ? { revocation: body.revocation_endpoint } : {}),
    };
    return this.endpoints;
  }

  /** silent sign-in with the stored refresh token; false also when the network is not there yet (a retry is set) */
  async restore(): Promise<boolean> {
    if (!this.options.store.load()) return false;
    return (await this.accessToken({ force: true }).catch(() => undefined)) !== undefined;
  }

  async accessToken(options: { force?: boolean } = {}): Promise<string | undefined> {
    if (!options.force && this.tokens && this.tokens.expiresAt - this.now() > 30_000)
      return this.tokens.accessToken;
    // signed in but without a usable token: callers retry, which keeps the line and the call on it
    if (this.lost) throw new SessionError('UNAVAILABLE');
    if (!this.options.store.load()) return undefined;
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** finishes the authorization code flow started in the browser */
  async completeLogin(input: { code: string; codeVerifier: string; redirectUri: string }) {
    const endpoints = await this.discover();
    const generation = this.generation;
    const response = await this.options
      .fetch(endpoints.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: input.code,
          redirect_uri: input.redirectUri,
          client_id: this.options.clientId,
          code_verifier: input.codeVerifier,
        }).toString(),
      })
      .catch(() => undefined);
    if (!response?.ok || !(await this.storeTokens(response, generation)))
      throw new SessionError('TOKEN');
    this.options.onAccessToken?.(this.tokens!.accessToken);
    this.options.onSession?.(this.user());
  }

  async logout(): Promise<void> {
    const refreshToken = this.options.store.load();
    this.clearSession();
    const revocation = this.endpoints?.revocation;
    if (!refreshToken || !revocation) return;
    await this.options
      .fetch(revocation, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: refreshToken,
          token_type_hint: 'refresh_token',
          client_id: this.options.clientId,
        }).toString(),
      })
      .catch(() => undefined);
  }

  /** the device reports its call here: a session lost during a call ends with it */
  callChanged(up: boolean): void {
    this.callUp = up;
    if (this.lost && !up) this.clearSession();
  }

  private clearSession(): void {
    this.generation += 1;
    this.refreshTimer?.cancel();
    this.refreshTimer = undefined;
    this.tokens = undefined;
    this.lost = false;
    this.options.store.save(undefined);
    this.options.onSession?.(undefined);
  }

  private async refresh(): Promise<string | undefined> {
    const refreshToken = this.options.store.load();
    if (!refreshToken) return undefined;
    const generation = this.generation;
    const hadSession = this.tokens !== undefined;
    const unavailable = () => {
      this.scheduleRefresh(30_000);
      if (this.tokens && this.tokens.expiresAt > this.now()) return this.tokens.accessToken;
      throw new SessionError('UNAVAILABLE');
    };
    let endpoints: Endpoints;
    try {
      endpoints = await this.discover();
    } catch {
      return unavailable();
    }
    const response = await this.options
      .fetch(endpoints.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: this.options.clientId,
        }).toString(),
      })
      .catch(() => undefined);
    if (generation !== this.generation) return undefined;
    if (!response) return unavailable();
    if (response.status === 400 || response.status === 401) {
      const refusal = (await response.json().catch(() => undefined)) as
        { error_description?: unknown } | null | undefined;
      if (generation !== this.generation) return undefined;
      return this.refused(refusal?.error_description === ACCOUNT_DISABLED);
    }
    if (!response.ok) return unavailable();
    const stored = await this.storeTokens(response, generation);
    if (generation !== this.generation) return undefined;
    if (!stored) return unavailable();
    this.options.onAccessToken?.(this.tokens!.accessToken);
    if (!hadSession) this.options.onSession?.(this.user());
    return this.tokens!.accessToken;
  }

  /** invalid_grant: the session ended at Keycloak (expired, revoked or reused), or the account was disabled */
  private refused(accountDisabled: boolean): string | undefined {
    const tokens = this.tokens;
    if (!tokens || accountDisabled || !this.callUp) {
      this.clearSession();
      return undefined;
    }
    this.refreshTimer?.cancel();
    this.refreshTimer = undefined;
    this.options.store.save(undefined);
    this.lost = true;
    this.options.onLostDuringCall?.();
    if (tokens.expiresAt > this.now()) return tokens.accessToken;
    throw new SessionError('UNAVAILABLE');
  }

  private async storeTokens(response: Response, generation: number): Promise<boolean> {
    const body = (await response.json().catch(() => undefined)) as
      Record<string, unknown> | undefined;
    if (generation !== this.generation) return false;
    const accessToken = body?.access_token;
    const refreshToken = body?.refresh_token;
    const expiresIn = body?.expires_in;
    if (
      typeof accessToken !== 'string' ||
      typeof refreshToken !== 'string' ||
      typeof expiresIn !== 'number' ||
      expiresIn <= 0
    )
      return false;
    this.options.store.save(refreshToken);
    this.lost = false;
    this.tokens = { accessToken, expiresAt: this.now() + expiresIn * 1000 };
    this.scheduleRefresh(Math.max(10_000, expiresIn * 1000 - 60_000));
    return true;
  }

  private scheduleRefresh(ms: number): void {
    this.refreshTimer?.cancel();
    this.refreshTimer = this.setTimer(
      () => void this.accessToken({ force: true }).catch(() => undefined),
      ms,
    );
  }
}
