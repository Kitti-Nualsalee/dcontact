/**
 * #1187 U7.3: signing in again renews the SSO session - checked against a real Keycloak before the button is turned on
 *
 *   node scripts/keycloak-session-renewal.boundary.mjs          (needs Docker only)
 *
 * Builds the Keycloak image Solo runs (infra/keycloak/Dockerfile), starts it in dev mode with Solo's realm template on a
 * throwaway PostgreSQL, and prepares the flow with the same command as `solo-uat.sh app`. Every
 * sign-in goes through the real forms. Nothing outside these containers is read or changed.
 *
 * A session is "renewed" when its refresh token gets the whole maximum lifespan again, and "not renewed" when the time left keeps
 * running down and the refresh token from before still works.
 *
 * SESSION_RENEWAL_IMAGE=<image> skips the image build.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = resolve(import.meta.dirname, '..');
const CONTAINER = `dcontact-session-renewal-${randomUUID().slice(0, 8)}`;
const DATABASE = `${CONTAINER}-db`;
const ADMIN_PASSWORD = randomBytes(12).toString('hex');
const PASSWORD = `u73-${randomBytes(8).toString('hex')}`;
const REDIRECT = 'https://workspace.example.test/';
const LIFESPAN = 600;
/** how long a session ages before it is used again, and the tolerance for slow runners; the first must stay clearly larger */
const AGE_SECONDS = 8;
const TOLERANCE = 4;
/** Keycloak counts whole seconds and forgives one: only a token at least two seconds older than a renewal is refused */
const REFUSED_AFTER_MS = 2100;
const FLOW_ARGS = ['--browser-flow-only', '--renew-session-on-reauth'];

const work = mkdtempSync(join(tmpdir(), 'session-renewal-'));
let base = '';
let adminToken = '';

const docker = (...args) => execFileSync('docker', args, { cwd: ROOT, encoding: 'utf8' }).trim();

async function admin(method, path, body) {
  const response = await fetch(`${base}/admin/realms/dcontact${path}`, {
    method,
    headers: {
      authorization: `Bearer ${adminToken}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path} -> ${response.status} ${text}`);
  return { body: text ? JSON.parse(text) : undefined, location: response.headers.get('location') };
}

async function signInAdmin() {
  const response = await fetch(`${base}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: ADMIN_PASSWORD,
    }),
  });
  assert.equal(response.status, 200, 'admin sign-in');
  adminToken = (await response.json()).access_token;
}

function setup(...args) {
  return spawnSync(
    process.execPath,
    [join(ROOT, 'scripts/keycloak-account-service-setup.mjs'), ...args],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        KEYCLOAK_ADMIN_URL: base,
        KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME: 'admin',
        KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD,
      },
    },
  );
}

/** RFC 6238 with the raw secret as Keycloak stores it (UTF-8 bytes) */
function totp(secret, at = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', Buffer.from(secret, 'utf8')).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** a code no window near the current one accepts */
function wrongCode(secret) {
  const valid = new Set([-2, -1, 0, 1, 2].map((step) => totp(secret, Date.now() + step * 30_000)));
  let code = 0;
  while (valid.has(String(code).padStart(6, '0'))) code += 1;
  return String(code).padStart(6, '0');
}

async function createUser({ otp = false } = {}) {
  const username = `u73-${randomUUID().slice(0, 8)}@example.test`;
  const otpSecret = otp ? randomBytes(15).toString('base64url').slice(0, 20) : undefined;
  const { location } = await admin('POST', '/users', {
    username,
    email: username,
    emailVerified: true,
    enabled: true,
    firstName: 'Session',
    lastName: 'Renewal',
    credentials: [
      { type: 'password', value: PASSWORD, temporary: false },
      ...(otpSecret
        ? [
            {
              type: 'otp',
              secretData: JSON.stringify({ value: otpSecret }),
              credentialData: JSON.stringify({
                subType: 'totp',
                digits: 6,
                counter: 0,
                period: 30,
                algorithm: 'HmacSHA1',
              }),
            },
          ]
        : []),
    ],
  });
  return { id: location.split('/').pop(), username, otpSecret };
}

/** an organization as the API creates it for a tenant */
async function createOrganization(...members) {
  const alias = `org-${randomUUID().slice(0, 8)}`;
  const organization = {
    name: alias,
    alias,
    enabled: true,
    domains: [{ name: `${alias}.test`, verified: true }],
    attributes: { tenant_id: [randomUUID()] },
  };
  const { location } = await admin('POST', '/organizations', organization);
  const path = `/organizations/${location.split('/').pop()}`;
  for (const member of members) await admin('POST', `${path}/members`, member.id);
  return {
    requireMfa: () =>
      admin('PUT', path, {
        ...organization,
        attributes: { ...organization.attributes, dc_mfa_required: ['true'] },
      }),
  };
}

const decode = (value) =>
  value
    .replaceAll('&amp;', '&')
    .replaceAll('&#39;', "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));

/** what the page asks for */
function pageOf(html) {
  const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
  const has = (name) => new RegExp(`name="${name}"`).test(html);
  const kind = has('totpSecret')
    ? 'setup-otp'
    : has('password-new')
      ? 'update-password'
      : has('otp')
        ? 'otp'
        : has('password')
          ? 'password'
          : has('username')
            ? 'username'
            : 'unknown';
  return {
    kind,
    action: action && decode(action),
    asksUsername: /id="username"[^>]*type="text"|type="text"[^>]*id="username"/.test(html),
    totpSecret: /name="totpSecret"[^>]*value="([^"]+)"/.exec(html)?.[1],
  };
}

/** one browser: its cookies outlive every sign-in, like the Workspace page and its popup */
class Browser {
  #cookies = new Map();

  async #follow(url, init = {}) {
    let next = url;
    let options = init;
    for (let hop = 0; hop < 10; hop += 1) {
      const response = await fetch(next, {
        ...options,
        redirect: 'manual',
        headers: { cookie: [...this.#cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
      });
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const at = pair.indexOf('=');
        if (/;\s*max-age=0/i.test(cookie)) this.#cookies.delete(pair.slice(0, at));
        else this.#cookies.set(pair.slice(0, at), pair.slice(at + 1));
      }
      const location = response.headers.get('location');
      if (!location) {
        const html = await response.text();
        return pageOf(html);
      }
      const target = new URL(location, next);
      if (target.href.startsWith(REDIRECT)) return { kind: 'done', params: target.searchParams };
      next = target;
      options = {};
    }
    throw new Error('too many redirects');
  }

  async open(prompt, extra = {}) {
    this.clientId = extra.client_id ?? 'agent-desktop';
    this.verifier = randomBytes(32).toString('base64url');
    const url = new URL(`${base}/realms/dcontact/protocol/openid-connect/auth`);
    url.search = new URLSearchParams({
      client_id: 'agent-desktop',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'openid',
      state: randomUUID(),
      code_challenge: createHash('sha256').update(this.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(prompt ? { prompt } : {}),
      ...extra,
    }).toString();
    this.page = await this.#follow(url);
    return this.page;
  }

  /** a realm with organizations asks for the username on a page of its own */
  async openForm(user, prompt, extra) {
    await this.open(prompt, extra);
    if (this.page.kind === 'username') await this.submit({ username: user.username });
    assert.equal(this.page.kind, 'password');
  }

  async submit(fields) {
    assert.ok(this.page.action, `no form on the ${this.page.kind} page`);
    this.page = await this.#follow(this.page.action, {
      method: 'POST',
      body: new URLSearchParams(fields),
    });
    return this.page;
  }

  submitPassword(user, password = PASSWORD) {
    return this.submit(
      this.page.asksUsername ? { username: user.username, password } : { password },
    );
  }

  async tokens() {
    assert.equal(this.page.kind, 'done', `expected the end of the sign-in, got ${this.page.kind}`);
    const code = this.page.params.get('code');
    assert.ok(code, `no code: ${this.page.params.get('error')}`);
    const response = await fetch(`${base}/realms/dcontact/protocol/openid-connect/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: this.clientId,
        redirect_uri: REDIRECT,
        code,
        code_verifier: this.verifier,
      }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  }

  async signIn(user, prompt) {
    await this.openForm(user, prompt);
    await this.submitPassword(user);
    if (user.otpSecret) {
      assert.equal(this.page.kind, 'otp');
      await this.submit({ otp: totp(user.otpSecret) });
    }
    return this.tokens();
  }
}

async function refresh(tokens, clientId = 'agent-desktop') {
  const response = await fetch(`${base}/realms/dcontact/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    }),
  });
  const body = await response.json();
  // the app keeps the token it got back; the one it sent is used up
  if (response.ok) Object.assign(tokens, body);
  return { status: response.status, body };
}

const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
const sessionOf = (tokens) => claimsOf(tokens.access_token).sid;

const assertWhole = (tokens, label) =>
  assert.ok(
    tokens.refresh_expires_in >= LIFESPAN - TOLERANCE,
    `${label}: ${tokens.refresh_expires_in}s left, expected the whole ${LIFESPAN}s`,
  );
const assertRunningDown = (tokens, label) =>
  assert.ok(
    tokens.refresh_expires_in <= LIFESPAN - AGE_SECONDS,
    `${label}: ${tokens.refresh_expires_in}s left, expected at most ${LIFESPAN - AGE_SECONDS}s`,
  );

async function assertNotRenewed(before, label) {
  const { status, body } = await refresh(before);
  assert.equal(status, 200, `${label}: the sign-in in use must go on (${JSON.stringify(body)})`);
  assertRunningDown(body, label);
  await sleep(REFUSED_AFTER_MS);
}

async function assertRenewed(before, renewed, label) {
  assert.equal(sessionOf(renewed), sessionOf(before), `${label}: the same SSO session`);
  assertWhole(renewed, label);
  const own = await refresh(renewed);
  assert.equal(own.status, 200, `${label}: the new sign-in must work`);
  assertWhole(own.body, `${label}, after a refresh`);
  const old = await refresh(before);
  assert.deepEqual([old.status, old.body.error], [400, 'invalid_grant'], `${label}: the old token`);
}

/** a signed-in browser whose session has been running for a while */
async function agedSession(user) {
  const browser = new Browser();
  const tokens = await browser.signIn(user);
  assertWhole(tokens, 'the first sign-in');
  await sleep(AGE_SECONDS * 1000);
  return { browser, tokens };
}

async function until(name, container, ready) {
  const deadline = Date.now() + 240_000;
  while (!(await ready())) {
    const running = docker('inspect', '-f', '{{.State.Running}}', container) === 'true';
    if (!running || Date.now() > deadline) {
      const logs = spawnSync('docker', ['logs', '--tail', '60', container], { encoding: 'utf8' });
      throw new Error(`${name} did not start:\n${logs.stdout}${logs.stderr}`);
    }
    await sleep(1000);
  }
}

before(async () => {
  const image =
    process.env.SESSION_RENEWAL_IMAGE ??
    docker('build', '-q', '-f', 'infra/keycloak/Dockerfile', '.');
  const realm = JSON.parse(
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'infra/solo/bin/render-realm.mjs'),
        'console.example.test',
        'workspace.example.test',
      ],
      { encoding: 'utf8' },
    ),
  );
  // the maximum lifespan must be what ends the session; a code may be used twice so the test does not wait for new windows
  Object.assign(realm, {
    sslRequired: 'none',
    ssoSessionMaxLifespan: LIFESPAN,
    ssoSessionIdleTimeout: LIFESPAN,
    otpPolicyCodeReusable: true,
    // as on Solo: every refresh token works once
    revokeRefreshToken: true,
    refreshTokenMaxReuse: 0,
    attributes: { ...realm.attributes, realmReusableOtpCode: 'true' },
  });
  const realmFile = join(work, 'realm-dcontact.json');
  writeFileSync(realmFile, JSON.stringify(realm), { mode: 0o644 });
  // the copy keeps the modes, and Keycloak runs as another user
  chmodSync(work, 0o755);
  docker('network', 'create', CONTAINER);
  docker(
    'run',
    '-d',
    '--name',
    DATABASE,
    '--network',
    CONTAINER,
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_USER=keycloak',
    '-e',
    `POSTGRES_PASSWORD=${ADMIN_PASSWORD}`,
    'postgres:16-alpine',
  );
  await until('PostgreSQL', DATABASE, async () => {
    // over TCP: the server the image starts for its own set-up listens on the socket only
    const args = ['exec', DATABASE, 'pg_isready', '-h', '127.0.0.1', '-U', 'keycloak'];
    return spawnSync('docker', args).status === 0;
  });
  docker(
    'create',
    '--name',
    CONTAINER,
    '--network',
    CONTAINER,
    '-e',
    'KC_DB=postgres',
    '-e',
    `KC_DB_URL=jdbc:postgresql://${DATABASE}:5432/keycloak`,
    '-e',
    'KC_DB_USERNAME=keycloak',
    '-e',
    `KC_DB_PASSWORD=${ADMIN_PASSWORD}`,
    '-p',
    '127.0.0.1::8080',
    '-e',
    'KC_HTTP_RELATIVE_PATH=/auth',
    '-e',
    'KC_HOSTNAME_STRICT=false',
    '-e',
    'KC_BOOTSTRAP_ADMIN_USERNAME=admin',
    '-e',
    `KC_BOOTSTRAP_ADMIN_PASSWORD=${ADMIN_PASSWORD}`,
    image,
    'start-dev',
    '--import-realm',
    '--features=organization',
  );
  docker('cp', `${work}/.`, `${CONTAINER}:/opt/keycloak/data/import/`);
  docker('start', CONTAINER);
  base = `http://${docker('port', CONTAINER, '8080/tcp').split('\n')[0]}/auth`;
  await until('Keycloak', CONTAINER, () =>
    // on Node 20 a request the starting server accepts and then drops may never settle, not even with an abort signal
    Promise.race([
      fetch(`${base}/realms/dcontact`).then(
        (response) => response.ok,
        () => false,
      ),
      sleep(5000).then(() => false),
    ]),
  );
  await signInAdmin();
  // Solo has organizations, and the sign-in pages differ once one exists
  await createOrganization();
});

// the admin token lives for one minute
beforeEach(signInAdmin);

after(() => {
  spawnSync('docker', ['rm', '-f', '-v', CONTAINER, DATABASE]);
  spawnSync('docker', ['network', 'rm', CONTAINER]);
  rmSync(work, { recursive: true, force: true });
});

test('without the step, signing in again does not give the session more time', async () => {
  const user = await createUser();
  const { browser, tokens } = await agedSession(user);
  const again = await browser.signIn(user, 'login');
  assert.equal(sessionOf(again), sessionOf(tokens));
  assertRunningDown(again, 'built-in browser flow');
});

test('the Solo deploy step sets up the flow, can be run again, and leaves the rest of the realm alone', async () => {
  const missing = setup(...FLOW_ARGS, '--verify');
  assert.notEqual(missing.status, 0, 'verify must fail before the setup');

  const { body: before } = await admin('GET', '');
  for (let run = 1; run <= 2; run += 1) {
    const result = setup(...FLOW_ARGS);
    assert.equal(result.status, 0, `run ${run}: ${result.stderr}`);
    const verified = setup(...FLOW_ARGS, '--verify');
    assert.equal(verified.status, 0, `verify ${run}: ${verified.stderr}`);
  }
  const { body: changed } = await admin('GET', '');
  assert.deepEqual(changed, { ...before, browserFlow: 'dcontact-browser' });
  const { body: clients } = await admin('GET', '/clients?clientId=dcontact-account-service');
  assert.deepEqual(clients, [], 'no service account');

  const { body: steps } = await admin('GET', '/authentication/flows/dcontact-browser/executions');
  assert.equal(
    steps.filter((step) => step.providerId === 'dc-reauth-renews-session').length,
    1,
    'running the setup again must not add the step twice',
  );
});

test('the password renews the session, twice in a row', async () => {
  const user = await createUser();
  const { browser, tokens } = await agedSession(user);
  const first = await browser.signIn(user, 'login');
  await assertRenewed(tokens, first, 'first renewal');
  await sleep(AGE_SECONDS * 1000);
  const second = await browser.signIn(user, 'login');
  await assertRenewed(first, second, 'second renewal');

  // Console and D-Phone on the same computer: new tokens from the cookie, no form
  await browser.open('none');
  assertWhole(await browser.tokens(), 'another app after the renewal');
});

test('another app that refreshed in the second of the renewal keeps a sign-in that works', async () => {
  // as D-Phone on the same computer: its own client on the same SSO session. Keycloak forgives one second, so a token
  // issued just before the renewal outlives it
  const clientId = 'other-app';
  const { body: clients } = await admin('GET', '/clients?clientId=agent-desktop');
  const { id: _id, ...template } = clients[0];
  await admin('POST', '/clients', { ...template, clientId, name: clientId, protocolMappers: [] });
  const user = await createUser();
  const { browser } = await agedSession(user);
  const issuer = claimsOf((await browser.signIn(user, 'login')).access_token).iss;
  let outlived = false;
  for (let attempt = 1; attempt <= 10 && !outlived; attempt += 1) {
    await sleep(REFUSED_AFTER_MS);
    await browser.open('none', { client_id: clientId });
    const other = await browser.tokens();
    await browser.openForm(user, 'login');
    assert.equal((await refresh(other, clientId)).status, 200);
    await browser.submitPassword(user);
    await browser.tokens();
    const first = await refresh(other, clientId);
    // more than a second passed: refused as a whole, which the app handles by signing in again
    if (first.status === 400) continue;
    outlived = true;
    for (const token of [first.body.access_token, first.body.refresh_token])
      assert.equal(claimsOf(token).iss, issuer, 'the issuer after the renewal');
    const second = await refresh(other, clientId);
    assert.equal(second.status, 200, `the next refresh: ${JSON.stringify(second.body)}`);
    assertWhole(second.body, 'the other app');
  }
  assert.ok(outlived, 'no refresh landed inside the second Keycloak forgives');
});

test('the cookie alone does not renew', async () => {
  const user = await createUser();
  const { browser, tokens } = await agedSession(user);
  for (const prompt of [undefined, 'none']) {
    assert.equal((await browser.open(prompt)).kind, 'done');
    assertRunningDown(await browser.tokens(), `prompt=${prompt}`);
  }
  await assertNotRenewed(tokens, 'cookie only');
});

test('a wrong password, or a popup closed before the password, does not renew', async () => {
  const user = await createUser();
  const { browser, tokens } = await agedSession(user);
  await browser.openForm(user, 'login');
  await assertNotRenewed(tokens, 'popup left open');
  assert.equal((await browser.submitPassword(user, 'not-the-password')).kind, 'password');
  await assertNotRenewed(tokens, 'wrong password');
  assert.equal((await browser.submitPassword(user)).kind, 'done');
  await assertRenewed(tokens, await browser.tokens(), 'right password afterwards');
});

/** password given, then no code, a wrong code and at last the right code */
async function checkOtp(user, label) {
  const { browser, tokens } = await agedSession(user);
  await browser.openForm(user, 'login');
  assert.equal((await browser.submitPassword(user)).kind, 'otp', label);
  await assertNotRenewed(tokens, `${label}: password without a code`);
  assert.equal((await browser.submit({ otp: wrongCode(user.otpSecret) })).kind, 'otp', label);
  await assertNotRenewed(tokens, `${label}: wrong code`);
  assert.equal((await browser.submit({ otp: totp(user.otpSecret) })).kind, 'done', label);
  await assertRenewed(tokens, await browser.tokens(), `${label}: right code`);
}

test('with OTP on the account, only the right code renews', async () => {
  await checkOtp(await createUser({ otp: true }), 'account OTP');
});

test('with 2FA required by the organization, only the right code renews', async () => {
  const withOtp = await createUser({ otp: true });
  const withoutOtp = await createUser();
  const organization = await createOrganization(withOtp, withoutOtp);

  // signed in before the organization turned 2FA on, and has no OTP yet
  const { browser, tokens } = await agedSession(withoutOtp);
  await organization.requireMfa();
  await checkOtp(withOtp, 'organization 2FA');

  await browser.openForm(withoutOtp, 'login');
  assert.equal((await browser.submitPassword(withoutOtp)).kind, 'setup-otp');
  await assertNotRenewed(tokens, 'OTP set-up waiting');
  const otpSecret = browser.page.totpSecret;
  assert.ok(otpSecret, 'the set-up page must carry the secret');
  await browser.submit({ totp: totp(otpSecret), totpSecret: otpSecret, userLabel: 'phone' });
  const enrolled = await browser.tokens();
  assertRunningDown(enrolled, 'the sign-in that set up OTP');
  await sleep(REFUSED_AFTER_MS);
  const renewed = await browser.signIn({ ...withoutOtp, otpSecret }, 'login');
  await assertRenewed(enrolled, renewed, 'the next sign-in with the new OTP');
});

test('a password change that is waiting does not renew until it is done', async () => {
  const user = await createUser();
  const { browser, tokens } = await agedSession(user);
  await admin('PUT', `/users/${user.id}`, {
    ...(await admin('GET', `/users/${user.id}`)).body,
    requiredActions: ['UPDATE_PASSWORD'],
  });
  await browser.openForm(user, 'login');
  assert.equal((await browser.submitPassword(user)).kind, 'update-password');
  await assertNotRenewed(tokens, 'password change waiting');
  const changed = `${PASSWORD}-new`;
  await browser.submit({ 'password-new': changed, 'password-confirm': changed });
  assertRunningDown(await browser.tokens(), 'the sign-in that changed the password');

  await browser.openForm(user, 'login');
  await browser.submitPassword(user, changed);
  assertWhole(await browser.tokens(), 'the next sign-in');
});

// Keycloak finds these only after the last step of the forms, so nothing is set on the user beforehand
for (const { name, realm, extra, emailVerified = true } of [
  { name: 'an expired password', realm: { passwordPolicy: 'forceExpiredPasswordChange(0)' } },
  { name: 'an unverified email', realm: { verifyEmail: true }, emailVerified: false },
  { name: 'an action the app asked for', extra: { kc_action: 'UPDATE_PASSWORD' } },
]) {
  test(`${name}, found after the password, does not renew and keeps the sign-in in use`, async () => {
    const user = await createUser();
    const { browser, tokens } = await agedSession(user);
    const original = (await admin('GET', '')).body;
    if (realm) await admin('PUT', '', realm);
    if (!emailVerified)
      await admin('PUT', `/users/${user.id}`, {
        ...(await admin('GET', `/users/${user.id}`)).body,
        emailVerified,
      });
    try {
      await browser.openForm(user, 'login', extra);
      assert.notEqual((await browser.submitPassword(user)).kind, 'done');
      await assertNotRenewed(tokens, name);
      // interaction_required is right: the session is known, the action comes first. login_required = the session is gone
      const { params } = await browser.open('none');
      assert.notEqual(params.get('error'), 'login_required', 'the cookie must stay valid');
    } finally {
      await admin('PUT', '', {
        passwordPolicy: original.passwordPolicy ?? '',
        verifyEmail: original.verifyEmail,
      });
    }
  });
}

test('a renewal leaves the session of the same user in another browser alone', async () => {
  const user = await createUser();
  const here = await agedSession(user);
  const there = await agedSession(user);
  await assertRenewed(here.tokens, await here.browser.signIn(user, 'login'), 'this browser');
  await assertNotRenewed(there.tokens, 'the other browser');
});

test('the deploy step does not take over a browser flow of another owner', async () => {
  const { body: realm } = await admin('GET', '');
  await admin('POST', '/authentication/flows/browser/copy', { newName: 'someone else' });
  await admin('PUT', '', { ...realm, browserFlow: 'someone else' });
  const refused = setup(...FLOW_ARGS);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /someone else/);
  assert.equal((await admin('GET', '')).body.browserFlow, 'someone else');
  await admin('PUT', '', realm);
});
