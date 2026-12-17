/** Tests only: Keycloak as far as the extension sees it - one-time refresh tokens and an SSO session in the browser */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export class FakeKeycloak {
  readonly state = {
    /** who is signed in to the browser */
    sso: undefined as string | undefined,
    /** instead of access-1, access-2, ... */
    accessToken: undefined as string | undefined,
    refuse: undefined as { status: number; error: string } | undefined,
    refreshes: 0,
    revoked: [] as string[],
    prompts: [] as (string | null)[],
    origins: new Set<string>(),
  };
  private readonly key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  private readonly codes = new Map<string, string>();
  private readonly server: Server;
  private issued = 0;
  private refreshToken: string | undefined;
  private user = '';

  private constructor() {
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  static async start(): Promise<FakeKeycloak> {
    const keycloak = new FakeKeycloak();
    await new Promise<void>((resolve) => keycloak.server.listen(0, '127.0.0.1', resolve));
    return keycloak;
  }

  get issuer(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** the session behind the refresh token ends */
  endSession(): void {
    this.refreshToken = undefined;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private tokens() {
    this.issued += 1;
    this.refreshToken = `refresh-${this.issued}`;
    const now = Math.floor(Date.now() / 1000);
    const body = `${encode({ alg: 'RS256' })}.${encode({
      iss: this.issuer,
      aud: 'dphone-extension',
      sub: this.user,
      name: `Name ${this.user}`,
      iat: now,
      exp: now + 300,
    })}`;
    return {
      access_token: this.state.accessToken ?? `access-${this.issued}`,
      refresh_token: this.refreshToken,
      id_token: `${body}.${sign('RSA-SHA256', Buffer.from(body), this.key).toString('base64url')}`,
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'openid',
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { state, issuer } = this;
    const url = new URL(request.url ?? '/', issuer);
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const form = new URLSearchParams(raw);
    if (request.headers.origin) {
      state.origins.add(request.headers.origin);
      response.setHeader('access-control-allow-origin', request.headers.origin);
    }
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration')
      return answer(200, {
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        revocation_endpoint: `${issuer}/revoke`,
      });
    if (url.pathname === '/auth') return this.authorize(url, response);
    if (url.pathname === '/revoke') {
      state.revoked.push(form.get('token') ?? '');
      return answer(200, {});
    }
    if (form.get('grant_type') === 'authorization_code') {
      const user = this.codes.get(form.get('code') ?? '');
      if (!user || !form.get('code_verifier')) return answer(400, { error: 'invalid_grant' });
      this.user = user;
      return answer(200, this.tokens());
    }
    state.refreshes += 1;
    if (state.refuse) return answer(state.refuse.status, { error: state.refuse.error });
    if (form.get('refresh_token') !== this.refreshToken)
      return answer(400, { error: 'invalid_grant' });
    return answer(200, this.tokens());
  }

  private authorize(url: URL, response: ServerResponse): void {
    const { state } = this;
    if (url.searchParams.has('signed-in')) state.sso = url.searchParams.get('signed-in')!;
    else state.prompts.push(url.searchParams.get('prompt'));
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    if (!state.sso && url.searchParams.get('prompt') !== 'none') {
      url.searchParams.set('signed-in', 'somchai');
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<a id="sign-in" href="${url.href.replaceAll('&', '&amp;')}">Sign in</a>`);
      return;
    }
    const answer = new URL(url.searchParams.get('redirect_uri')!);
    answer.searchParams.set('state', url.searchParams.get('state') ?? '');
    if (state.sso) {
      const code = `code-${this.codes.size}`;
      this.codes.set(code, state.sso);
      answer.searchParams.set('code', code);
    } else answer.searchParams.set('error', 'login_required');
    response.writeHead(302, { location: answer.href });
    response.end();
  }
}
