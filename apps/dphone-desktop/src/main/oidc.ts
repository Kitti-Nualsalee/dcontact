/**
 * Sign-in for D-Phone desktop (ADR-039 item 4, #1106): OAuth 2.0 Authorization Code + PKCE in the system browser
 * with a loopback redirect (RFC 8252). The app never sees the password.
 *
 * Keycloak rotates refresh tokens and detects reuse (realm decision #487), so every refresh stores the new token
 * and concurrent callers share one refresh request.
 *
 * Keycloak can refuse the refresh token while the app is in use: the session reached its end, or the user signed in
 * again elsewhere and the session started over (#1187). That must not cut a call (ADR-039, ADR-026 item 4): the user
 * stays until the call is over, then the app signs in again by itself from the browser's SSO session (`prompt=none`).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RefreshTokenStore {
  load(): string | undefined;
  save(token: string | undefined): void;
}

export interface SessionUser {
  name: string;
  username: string;
  agent: boolean;
}

export interface OidcOptions {
  issuer: string;
  clientId: string;
  fetch: typeof fetch;
  /** `background`: the user did not ask for this page, so do not take the focus where the OS allows it */
  openExternal(url: string, options?: { background: boolean }): Promise<void>;
  store: RefreshTokenStore;
  /** the page the browser shows after the redirect; already localised */
  callbackPage(result: 'success' | 'error' | 'silent'): string;
  onSession?(user: SessionUser | undefined): void;
  onAccessToken?(accessToken: string): void;
  /** the session was lost during a call: tell the user, who stays signed in until the call is over */
  onLostDuringCall?(): void;
  /** a call is up: a lost session waits for `callEnded()` */
  busy?(): boolean;
  now?: () => number;
  loginTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

interface Endpoints {
  authorization: string;
  token: string;
  revocation?: string;
}

interface Tokens {
  accessToken: string;
  expiresAt: number;
  /** when the SSO session ends; undefined when the refresh token does not say */
  sessionEndsAt?: number;
}

/** a second loss this soon after signing in again by itself means it does not help: ask the user */
const RECOVERY_INTERVAL_MS = 5 * 60_000;
const RECOVERY_TIMEOUT_MS = 60_000;

export class OidcError extends Error {
  constructor(
    readonly code:
      | 'DISCOVERY'
      | 'LOGIN_CANCELLED'
      | 'LOGIN_TIMEOUT'
      | 'STATE'
      | 'TOKEN'
      /** signed in, but no valid access token can be had right now (offline, identity provider down) */
      | 'UNAVAILABLE',
  ) {
    super(`oidc ${code}`);
  }
}

const base64url = (buffer: Buffer) => buffer.toString('base64url');

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** reads display claims from a JWT without verifying it: only used to label the UI, the server verifies */
export function displayClaims(accessToken: string): SessionUser | undefined {
  const payload = accessToken.split('.')[1];
  if (!payload) return;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const username = typeof claims.preferred_username === 'string' ? claims.preferred_username : '';
    const name = typeof claims.name === 'string' && claims.name ? claims.name : username;
    const roles = (claims.realm_access as { roles?: unknown } | undefined)?.roles;
    const agent = Array.isArray(roles) ? roles.includes('agent') : true;
    return { name, username, agent };
  } catch {
    return;
  }
}

/** how long the refresh token lives, from its own claims, so a wrong clock on this computer does not matter */
function lifetimeMs(refreshToken: string): number | undefined {
  try {
    const claims = JSON.parse(
      Buffer.from(refreshToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { exp?: unknown; iat?: unknown };
    if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') return;
    return claims.exp > claims.iat ? (claims.exp - claims.iat) * 1000 : undefined;
  } catch {
    return;
  }
}

export class OidcSession {
  private endpoints: Endpoints | undefined;
  private tokens: Tokens | undefined;
  private refreshing: Promise<string | undefined> | undefined;
  private refreshTimer: { cancel(): void } | undefined;
  private pendingLogin: { silent: boolean; cancel(): void } | undefined;
  /** Keycloak refused the refresh token while the app was in use; `recoverable` = the SSO session may live on */
  private lost: { recoverable: boolean } | undefined;
  private recovering = false;
  private recoveredAt: number | undefined;
  /** bumped on sign-out so a refresh answer that arrives afterwards is thrown away */
  private generation = 0;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => { cancel(): void };

  constructor(private readonly options: OidcOptions) {
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return { cancel: () => clearTimeout(handle) };
      });
  }

  user(): SessionUser | undefined {
    return this.tokens ? displayClaims(this.tokens.accessToken) : undefined;
  }

  /**
   * signs in silently with the stored refresh token; false when there is none, it no longer works, or the
   * identity provider cannot be reached yet (then a retry is scheduled and `onSession` fires once it works)
   */
  async restore(): Promise<boolean> {
    if (!this.options.store.load()) return false;
    return (await this.accessToken({ force: true }).catch(() => undefined)) !== undefined;
  }

  async accessToken(options: { force?: boolean } = {}): Promise<string | undefined> {
    if (!options.force && this.tokens && this.tokens.expiresAt - this.now() > 30_000)
      return this.tokens.accessToken;
    // signed in but without a usable token: callers retry, which keeps the line and a call on it
    if (this.lost) throw new OidcError('UNAVAILABLE');
    if (!this.options.store.load()) return undefined;
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async login(): Promise<void> {
    await this.authorize();
    this.options.onSession?.(this.user());
  }

  /** Keycloak ended the session and the app has not signed in again yet */
  signInEnded(): boolean {
    return this.lost !== undefined;
  }

  /** a call ended: deal with a session that was lost during it */
  callEnded(): void {
    this.settleLost();
  }

  private settleLost(): void {
    if (!this.lost || this.recovering) return;
    if (this.options.busy?.()) {
      this.options.onLostDuringCall?.();
      return;
    }
    if (this.lost.recoverable) void this.recover();
    else this.clearSession();
  }

  private async recover(): Promise<void> {
    const username = this.user()?.username;
    const generation = this.generation;
    this.recovering = true;
    this.recoveredAt = this.now();
    const recovered = await this.authorize({ username }).then(
      () => true,
      () => false,
    );
    this.recovering = false;
    if (generation !== this.generation) return;
    if (recovered) {
      this.options.onSession?.(this.user());
      return;
    }
    // a call may have come in meanwhile: then the sign-in page waits for it to end
    this.lost = { recoverable: false };
    this.settleLost();
  }

  /** `silent`: no page for the user to fill in, and only the same user may come back */
  private async authorize(silent?: { username: string | undefined }): Promise<void> {
    this.pendingLogin?.cancel();
    const started = this.generation;
    const endpoints = await this.discover();
    const { verifier, challenge } = pkcePair();
    const state = base64url(randomBytes(16));
    const { code, redirectUri } = await this.awaitRedirect(
      endpoints,
      challenge,
      state,
      silent !== undefined,
    );
    const tokens = await this.tokenRequest(
      endpoints,
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: this.options.clientId,
        code_verifier: verifier,
      },
      // a stored token refused while the user was signing in does not undo that sign-in
      silent ? started : this.generation,
      // the browser may have changed hands: never swap the user of a running app without asking
      silent && ((accessToken) => displayClaims(accessToken)?.username === silent.username),
    );
    if (!tokens) throw new OidcError('TOKEN');
  }

  cancelLogin(): void {
    this.pendingLogin?.cancel();
  }

  async logout(): Promise<void> {
    const refreshToken = this.options.store.load();
    this.pendingLogin?.cancel();
    this.clearSession();
    const endpoints = this.endpoints;
    if (!refreshToken || !endpoints?.revocation) return;
    await this.options
      .fetch(endpoints.revocation, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: refreshToken,
          token_type_hint: 'refresh_token',
          client_id: this.options.clientId,
        }),
      })
      .catch(() => undefined);
  }

  private clearSession(): void {
    this.generation += 1;
    this.refreshTimer?.cancel();
    this.refreshTimer = undefined;
    this.tokens = undefined;
    this.lost = undefined;
    // a sign-in the user started goes on; only the app's own attempt ends with the session
    if (this.pendingLogin?.silent) this.pendingLogin.cancel();
    this.options.store.save(undefined);
    this.options.onSession?.(undefined);
  }

  private async refresh(): Promise<string | undefined> {
    const refreshToken = this.options.store.load();
    if (!refreshToken) return undefined;
    const generation = this.generation;
    const hadSession = this.tokens !== undefined;
    const unavailable = () => {
      // offline or the identity provider is down: keep a token that still works, otherwise tell the caller
      // to retry; this is not a sign-out
      this.scheduleRefresh(30_000);
      if (this.tokens && this.tokens.expiresAt > this.now()) return this.tokens.accessToken;
      throw new OidcError('UNAVAILABLE');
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
        }),
      })
      .catch(() => undefined);
    if (generation !== this.generation) return undefined;
    if (!response) return unavailable();
    if (response.status === 400 || response.status === 401) {
      // the user signed in while the old token was being refused: that says nothing about the new session
      if (this.options.store.load() !== refreshToken) return this.tokens?.accessToken;
      // invalid_grant: the session ended at Keycloak (expired, revoked or reused) or started over
      return this.sessionLost();
    }
    if (!response.ok) return unavailable();
    const tokens = await this.storeTokens(response, generation);
    if (generation !== this.generation) return undefined;
    if (!tokens) return unavailable();
    this.options.onAccessToken?.(tokens.accessToken);
    // a start without network signs in later, when the first refresh goes through
    if (!hadSession) this.options.onSession?.(this.user());
    return tokens.accessToken;
  }

  private sessionLost(): string | undefined {
    const tokens = this.tokens;
    if (!tokens) {
      this.clearSession();
      return undefined;
    }
    const now = this.now();
    this.refreshTimer?.cancel();
    this.refreshTimer = undefined;
    this.options.store.save(undefined);
    this.lost = {
      // past its known end there is no SSO session to come back to: do not open a browser tab for nothing
      recoverable:
        (tokens.sessionEndsAt === undefined || now < tokens.sessionEndsAt) &&
        (this.recoveredAt === undefined || now - this.recoveredAt > RECOVERY_INTERVAL_MS),
    };
    this.settleLost();
    if (!this.tokens) return undefined;
    if (tokens.expiresAt > now) return tokens.accessToken;
    throw new OidcError('UNAVAILABLE');
  }

  private async storeTokens(
    response: Response,
    generation = this.generation,
    accept?: (accessToken: string) => boolean,
  ): Promise<Tokens | undefined> {
    const body = (await response.json().catch(() => undefined)) as
      Record<string, unknown> | undefined;
    if (generation !== this.generation) return undefined;
    const accessToken = body?.access_token;
    const refreshToken = body?.refresh_token;
    const expiresIn = body?.expires_in;
    if (
      typeof accessToken !== 'string' ||
      typeof refreshToken !== 'string' ||
      typeof expiresIn !== 'number' ||
      expiresIn <= 0
    )
      return undefined;
    if (accept && !accept(accessToken)) return undefined;
    const lifetime = lifetimeMs(refreshToken);
    this.options.store.save(refreshToken);
    this.lost = undefined;
    this.tokens = {
      accessToken,
      expiresAt: this.now() + expiresIn * 1000,
      ...(lifetime === undefined ? {} : { sessionEndsAt: this.now() + lifetime }),
    };
    // refresh a minute before expiry so the Hub gets auth.refresh in time
    this.scheduleRefresh(Math.max(10_000, expiresIn * 1000 - 60_000));
    return this.tokens;
  }

  private scheduleRefresh(ms: number): void {
    this.refreshTimer?.cancel();
    this.refreshTimer = this.setTimer(
      () => void this.accessToken({ force: true }).catch(() => undefined),
      ms,
    );
  }

  private async tokenRequest(
    endpoints: Endpoints,
    form: Record<string, string>,
    generation: number,
    accept?: (accessToken: string) => boolean,
  ): Promise<Tokens | undefined> {
    const response = await this.options
      .fetch(endpoints.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form),
      })
      .catch(() => undefined);
    if (!response?.ok) return undefined;
    const tokens = await this.storeTokens(response, generation, accept);
    if (tokens) this.options.onAccessToken?.(tokens.accessToken);
    return tokens;
  }

  private async discover(): Promise<Endpoints> {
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
      throw new OidcError('DISCOVERY');
    this.endpoints = {
      authorization: body.authorization_endpoint,
      token: body.token_endpoint,
      ...(sameOrigin(body.revocation_endpoint) ? { revocation: body.revocation_endpoint } : {}),
    };
    return this.endpoints;
  }

  /** opens the system browser and waits for the loopback redirect */
  private awaitRedirect(
    endpoints: Endpoints,
    challenge: string,
    state: string,
    silent: boolean,
  ): Promise<{ code: string; redirectUri: string }> {
    return new Promise((resolve, reject) => {
      let server: Server | undefined = undefined;
      let timer: { cancel(): void } | undefined;
      let redirectUri = '';
      const finish = (error: Error | undefined, code?: string) => {
        timer?.cancel();
        this.pendingLogin = undefined;
        server?.close();
        server?.closeAllConnections?.();
        if (error || !code) reject(error ?? new OidcError('LOGIN_CANCELLED'));
        else resolve({ code, redirectUri });
      };
      this.pendingLogin = { silent, cancel: () => finish(new OidcError('LOGIN_CANCELLED')) };
      server = createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (request.method !== 'GET' || url.pathname !== '/callback') {
          response.writeHead(404).end();
          return;
        }
        const code = url.searchParams.get('code');
        const ok = url.searchParams.get('state') === state && code !== null;
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
        });
        response.end(this.options.callbackPage(silent ? 'silent' : ok ? 'success' : 'error'));
        // a request with another state is not the answer to this sign-in (a stale tab, another page): keep waiting
        if (url.searchParams.get('state') !== state) return;
        if (!code) finish(new OidcError('LOGIN_CANCELLED'));
        else finish(undefined, code);
      });
      server.on('error', (error) => finish(error));
      server.listen(0, '127.0.0.1', () => {
        const { port } = (server as Server).address() as AddressInfo;
        redirectUri = `http://127.0.0.1:${port}/callback`;
        const url = new URL(endpoints.authorization);
        url.search = new URLSearchParams({
          response_type: 'code',
          client_id: this.options.clientId,
          redirect_uri: redirectUri,
          scope: 'openid',
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          ...(silent ? { prompt: 'none' } : {}),
        }).toString();
        timer = this.setTimer(
          () => finish(new OidcError('LOGIN_TIMEOUT')),
          silent ? RECOVERY_TIMEOUT_MS : (this.options.loginTimeoutMs ?? 5 * 60_000),
        );
        this.options
          .openExternal(url.href, { background: silent })
          .catch((error: Error) => finish(error));
      });
    });
  }
}
