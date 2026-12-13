import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { th } from './catalog';
import { thRegExp } from './locale-match';

// a deployment without dispositions (flag off): the two fixed outcomes
test.beforeEach(async ({ page }) => {
  await page.route('**/interactions/*/dispositions', (route) =>
    route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }),
  );
});

const originalId = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
const nextId = '7a33ac96-d87d-4ca4-ab75-f27e40e943bf';

function voiceSnapshot(interactionId = originalId, state = 'WRAPUP') {
  return {
    capabilities: { voiceWrapupV1: 1 },
    agent: { id: 'agent-one', displayName: 'Agent', extension: '1000', state: 'ACW' },
    interaction: {
      id: interactionId,
      state,
      direction: 'INBOUND',
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
      version: '1',
      caller: null,
      queue: null,
      offerExpiresAt: null,
      answeredAt: null,
      endedAt: null,
    },
  };
}

for (const fixture of ['Wrong tenant fixture', 'Missing claim fixture', 'Wrong issuer fixture']) {
  test(`${fixture}: an authenticated identity that fails verification must hide and clear the previous person's draft`, async ({
    page,
  }) => {
    await recoveryPage(page);
    await page.getByRole('button', { name: fixture, exact: true }).click();
    await expect(
      page.getByRole('textbox', { name: th('workspace:wrapup.note') }),
    ).not.toBeVisible();
    await expect(page.locator('textarea')).toHaveValue('');
    await expect(
      page.getByRole('status').filter({ hasText: th('workspace:recovery.identityChanged') }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
    await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue('');
  });
}

async function recoveryPage(page: Page, current: () => string = () => originalId) {
  await page.route('**/api/v1/navigation**', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/v1/me/work-session', (route) =>
    route.fulfill({ json: { holder: null } }),
  );
  await page.route('**/api/v1/me/work-session/acquire', (route) =>
    route.fulfill({ status: 409, json: { code: 'WORK_SESSION_HELD' } }),
  );
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: voiceSnapshot(current()),
    }),
  );
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  await page.getByRole('button', { name: th('workspace:wrapup.assisted'), exact: true }).click();
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('Synthetic draft');
}

test('the POST answer of an old identity does not return a draft or saved summary after switching accounts', async ({
  page,
}) => {
  let release: (() => void) | undefined;
  let received = false;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/wrapup-v1', async (route) => {
    received = true;
    await held;
    await route.fulfill({
      json: {
        interactionId: originalId,
        policyVersion: 1,
        state: 'COMPLETED',
        disposition: 'CUSTOMER_ASSISTED',
        note: 'Synthetic draft',
        recordedAt: '2026-10-17T07:00:00.000Z',
        legacy: false,
      },
    });
  });
  await recoveryPage(page);
  await page.getByRole('button', { name: th('workspace:wrapup.submit'), exact: true }).click();
  await expect.poll(() => received).toBe(true);
  await page.getByRole('button', { name: 'Other fixture', exact: true }).click();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).not.toBeVisible();
  release?.();
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue('');
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toHaveCount(0);
  const stored = await page.evaluate(() =>
    JSON.stringify({
      local: { ...localStorage },
      session: { ...sessionStorage },
      url: location.href,
    }),
  );
  expect(stored).not.toContain('Synthetic draft');
});

test('refresh/expire/locale during a call keeps the same SIP session and lease, then wrap-up is filled in', async ({
  page,
}) => {
  let state = 'ASSIGNED';
  let acquired = 0;
  let customerReads = 0;
  await page.route('**/api/v1/customer-360/work/*/customer', (route) => {
    customerReads++;
    expect(route.request().headers()['x-work-session-lease-id']).toBeTruthy();
    return route.fulfill({
      json: { interactionId: originalId, state: 'UNLINKED', linkageRevision: '0', canLink: true },
    });
  });
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/me/work-session')) acquired += 1;
  });
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({
      json: {
        groups: [{ id: 'live', labelKey: 'navigation.groups.live' }],
        apps: [
          {
            id: 'agent-workspace',
            groupId: 'live',
            labelKey: 'navigation.apps.agentWorkspace',
            hostApp: 'workspace',
            path: '/',
          },
        ],
        areas: [
          {
            id: 'workspace',
            labelKey: 'navigation.areas.workspace',
            sections: [
              {
                id: 'work',
                labelKey: 'navigation.sections.work',
                items: [{ appId: 'agent-workspace' }],
              },
            ],
          },
        ],
        pins: { appIds: ['agent-workspace'], source: 'TENANT', revision: 0 },
        limits: { maxPins: 15 },
        features: { shellV2: true },
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1, workCustomerV1: 1 },
        agent: { id: 'agent-one', displayName: 'Agent', extension: '1000', state: 'ACW' },
        interaction: {
          id: originalId,
          state,
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '1',
          caller: null,
          queue: null,
          offerExpiresAt: null,
          answeredAt: null,
          endedAt: null,
        },
      },
    }),
  );
  await page.route('**/sip-credentials', (route) =>
    route.fulfill({
      json: {
        leaseId: route.request().headers()['x-work-session-lease-id'],
        extension: '1000',
        authorizationUsername: '1000',
        authorizationPassword: 'synthetic-only',
        sipDomain: 'e2e.invalid',
        wssUrl: 'wss://e2e.invalid',
        telephonyNodeId: 'synthetic',
        iceServers: [],
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    }),
  );
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  await page.getByRole('button', { name: th('workspace:media.check'), exact: true }).click();
  expect(customerReads).toBe(0);
  await page
    .getByRole('region', { name: 'dphone' })
    .getByRole('button', { name: th('dphone:accept'), exact: true })
    .click();
  await expect(
    page.getByRole('region', { name: 'dphone' }).getByRole('status', { name: 'dphone' }),
  ).toHaveText(th('dphone:phase.ACTIVE'));
  state = 'ACTIVE';
  await expect(page.getByText(th('workspace:customer.unlinked'))).toBeVisible();
  const original = await page.evaluate(() => ({
    sip: window.__dcontactDphone?.sipSessionId(),
    lease: window.__dcontactDphone?.workSessionLeaseId(),
    time: performance.timeOrigin,
  }));
  expect(original.sip).toBeTruthy();
  expect(original.lease).toBeTruthy();
  const before = acquired;
  await page.getByRole('button', { name: 'Refresh fixture', exact: true }).click();
  await page.getByRole('button', { name: 'Expire fixture', exact: true }).click();
  await page.getByRole('button', { name: 'Locale fixture', exact: true }).click();
  await expect(
    page.getByRole('region', { name: 'dphone' }).getByRole('status', { name: 'dphone' }),
  ).toHaveText('On a call');
  await expect(page.getByText('This work has no customer link')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  const after = await page.evaluate(() => ({
    sip: window.__dcontactDphone?.sipSessionId(),
    lease: window.__dcontactDphone?.workSessionLeaseId(),
    time: performance.timeOrigin,
  }));
  expect(after).toEqual(original);
  expect(acquired).toBe(before);
  state = 'WRAPUP';
  await page.getByRole('button', { name: 'Hang up', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Summary note' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Summary note' }).fill('synthetic draft');
  await page.getByRole('button', { name: 'Locale fixture', exact: true }).click();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue(
    'synthetic draft',
  );
});

test('unknown after refresh/reconnect uses the same intent and does not carry the draft over to new work', async ({
  page,
}) => {
  let currentId = originalId;
  const attempts: Record<string, unknown>[] = [];
  const tokens: string[] = [];
  await page.route('**/wrapup-v1', async (route) => {
    attempts.push(route.request().postDataJSON());
    tokens.push(route.request().headers().authorization ?? '');
    if (attempts.length === 1) return route.abort('connectionreset');
    return route.fulfill({
      json: {
        interactionId: originalId,
        policyVersion: 1,
        state: 'COMPLETED',
        disposition: 'CUSTOMER_ASSISTED',
        note: 'Synthetic draft',
        recordedAt: '2026-10-17T07:00:00.000Z',
        legacy: false,
      },
    });
  });
  await page.route('**/wrapup-commands/*', (route) =>
    route.fulfill({ status: 404, json: { code: 'COMMAND_NOT_FOUND' } }),
  );
  await page.route('**/wrapup-result', (route) =>
    route.fulfill({ status: 409, json: { code: 'RESULT_NOT_COMMITTED' } }),
  );
  await recoveryPage(page, () => currentId);
  await page.getByRole('button', { name: th('workspace:wrapup.submit'), exact: true }).click();
  await expect(page.getByText(thRegExp('workspace:wrapup.unknown'))).toBeVisible();
  currentId = nextId;
  await page.getByRole('button', { name: 'Refresh fixture', exact: true }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(
    page.getByText(th('workspace:wrapup.recoveringInteraction', { interactionId: originalId })),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toBeDisabled();
  await expect(
    page.getByRole('button', { name: th('workspace:wrapup.submit'), exact: true }),
  ).toBeEnabled();
  await page.getByRole('button', { name: th('workspace:wrapup.submit'), exact: true }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue('');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(tokens).toEqual(['Bearer token-one', 'Bearer token-two']);
});

test('a blocked popup keeps the draft, with a warning before navigation/reload/signout', async ({
  page,
}) => {
  await page.route('**/oidc/.well-known/openid-configuration', (route) =>
    route.fulfill({
      json: {
        issuer: 'http://127.0.0.1:4173/oidc',
        authorization_endpoint: 'http://127.0.0.1:4173/oidc/authorize',
        token_endpoint: 'http://127.0.0.1:4173/oidc/token',
        userinfo_endpoint: 'http://127.0.0.1:4173/oidc/userinfo',
      },
    }),
  );
  await recoveryPage(page);
  await page.getByRole('button', { name: 'Expire fixture', exact: true }).click();
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.getByRole('button', { name: th('workspace:recovery.signIn'), exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: th('workspace:recovery.popupFailed') }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue(
    'Synthetic draft',
  );
  await page.evaluate(() => {
    const anchor = document.createElement('a');
    anchor.href = '/?view=supervisor&tenant=demo';
    anchor.textContent = 'Navigate fixture';
    document.body.append(anchor);
  });
  const navigationWarning = page.waitForEvent('dialog');
  const navigate = page.getByRole('link', { name: 'Navigate fixture' }).click();
  const navigationDialog = await navigationWarning;
  expect(navigationDialog.type()).toBe('confirm');
  await navigationDialog.dismiss();
  await navigate;
  expect(page.url()).toContain('authHarness=1');
  const signoutWarning = page.waitForEvent('dialog');
  const signout = page
    .getByRole('button', { name: th('workspace:status.signOut'), exact: true })
    .click();
  await (await signoutWarning).dismiss();
  await signout;
  const reloadWarning = page.waitForEvent('dialog');
  const reload = page.reload({ timeout: 2000 }).catch(() => undefined);
  const reloadDialog = await reloadWarning;
  expect(reloadDialog.type()).toBe('beforeunload');
  await reloadDialog.dismiss();
  await reload;
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue(
    'Synthetic draft',
  );
});

for (const invalid of ['nonce', 'state', 'cancel'] as const) {
  test(`OIDC popup ${invalid}: reject a wrong callback and retry the same account without losing the draft`, async ({
    page,
    context,
  }) => {
    const issuer = 'http://127.0.0.1:4173/oidc';
    let nonce = '';
    let valid = false;
    let leaseRequests = 0;
    let invalidCallbackSeen = false;
    context.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/me/work-session'))
        leaseRequests += 1;
      if (request.url().includes('state=incorrect-state')) invalidCallbackSeen = true;
    });
    await context.route('**/oidc/.well-known/openid-configuration', (route) =>
      route.fulfill({
        json: {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
        },
      }),
    );
    await context.route('**/oidc/authorize**', (route) => {
      const request = new URL(route.request().url());
      expect(request.searchParams.get('code_challenge_method')).toBe('S256');
      expect(request.searchParams.get('code_challenge')).toBeTruthy();
      nonce = request.searchParams.get('nonce') ?? '';
      expect(nonce).toBeTruthy();
      if (!valid && invalid === 'cancel')
        return route.fulfill({ contentType: 'text/html', body: '<p>Cancel fixture</p>' });
      const callback = new URL(request.searchParams.get('redirect_uri')!);
      callback.searchParams.set('code', 'synthetic-code');
      callback.searchParams.set(
        'state',
        !valid && invalid === 'state' ? 'incorrect-state' : request.searchParams.get('state')!,
      );
      return route.fulfill({ status: 302, headers: { location: callback.href } });
    });
    await context.route('**/oidc/token', async (route) => {
      expect(new URLSearchParams(route.request().postData()!).get('code_verifier')).toBeTruthy();
      const profile = {
        iss: issuer,
        aud: 'agent-desktop',
        sub: 'agent-one',
        tenant_id: '00000000-0000-4000-8000-000000000001',
        tenant_slug: 'demo',
        dc_user_id: 'agent-one',
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000),
        nonce: !valid && invalid === 'nonce' ? 'incorrect-nonce' : nonce,
      };
      const jwt = `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(profile)).toString('base64url')}.synthetic-signature`;
      return route.fulfill({
        json: { access_token: 'token-popup', token_type: 'Bearer', expires_in: 300, id_token: jwt },
      });
    });
    await context.route('**/oidc/userinfo', (route) =>
      route.fulfill({ json: { sub: 'agent-one' } }),
    );
    await recoveryPage(page);
    await page.getByRole('button', { name: 'Expire fixture', exact: true }).click();
    const before = leaseRequests;
    const opened = page.waitForEvent('popup');
    await page.getByRole('button', { name: th('workspace:recovery.signIn'), exact: true }).click();
    const popup = await opened;
    if (invalid === 'cancel') {
      await expect(popup.getByText('Cancel fixture')).toBeVisible();
      await popup.close();
    }
    if (invalid === 'state') {
      await expect.poll(() => invalidCallbackSeen).toBe(true);
      await popup.close().catch(() => undefined);
    }
    await expect(
      page.getByRole('alert').filter({ hasText: th('workspace:recovery.popupFailed') }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue(
      'Synthetic draft',
    );
    valid = true;
    const retried = page.waitForEvent('popup');
    await page.getByRole('button', { name: th('workspace:recovery.signIn'), exact: true }).click();
    const retryPopup = await retried;
    await expect.poll(() => retryPopup.isClosed()).toBe(true);
    await expect(
      page.getByRole('button', { name: th('workspace:recovery.signIn'), exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue(
      'Synthetic draft',
    );
    expect(leaseRequests).toBe(before);
  });
}

test('token refresh creates no new lease, and after auth is lost the draft is still visible in the same Workspace', async ({
  page,
}) => {
  let leaseReads = 0;
  const tokens: string[] = [];
  await page.route('**/api/v1/me/work-session', (route) => {
    leaseReads += 1;
    return route.fulfill({ status: 200, json: { holder: null } });
  });
  await page.route('**/api/v1/me/work-session/acquire', (route) =>
    route.fulfill({ status: 409, json: { code: 'WORK_SESSION_HELD' } }),
  );
  await page.route('**/api/v1/navigation**', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/v1/workspace/agent/snapshot', (route) => {
    tokens.push(route.request().headers().authorization ?? '');
    return route.fulfill({
      json: voiceSnapshot(),
    });
  });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  const note = page.getByRole('textbox', { name: th('workspace:wrapup.note') });
  await note.fill('Synthetic draft that must not be lost');
  await expect.poll(() => leaseReads).toBeGreaterThan(0);
  const before = leaseReads;
  await page.getByRole('button', { name: 'Refresh fixture', exact: true }).click();
  await expect(note).toHaveValue('Synthetic draft that must not be lost');
  await page.getByRole('button', { name: 'Expire fixture', exact: true }).click();
  await expect(note).toBeVisible();
  await expect(note).toHaveValue('Synthetic draft that must not be lost');
  expect(leaseReads).toBe(before);
  expect(tokens[0]).toBe('Bearer token-one');
  await page.getByRole('button', { name: 'Other fixture', exact: true }).click();
  await expect(note).not.toBeVisible();
  await expect(page.locator('textarea')).toHaveValue('');
  await expect(
    page.getByRole('status').filter({ hasText: th('workspace:recovery.identityChanged') }),
  ).toBeVisible();
  expect(leaseReads).toBe(before);
});
