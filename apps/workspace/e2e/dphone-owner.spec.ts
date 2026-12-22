import { test, expect } from './fixtures';
import type { Page, Route } from '@playwright/test';
import { ACCESS_TOKEN, REFRESH_TOKEN, dphoneFrame, messages, setup } from './embed-harness';
import { th } from './catalog';

async function activeOwner(page: Page, nested = false) {
  const fixture = await setup(page, { ownerWindow: true });
  const { server } = fixture;
  let frame = fixture.frame;
  if (nested) {
    await page.context().route('https://crm.example.test/outer', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<iframe id="wrapper" src="https://crm.example.test/wrapper" allow="microphone; autoplay"></iframe>',
      }),
    );
    await page.goto('https://crm.example.test/outer');
    frame = page.frameLocator('#wrapper').frameLocator('#dphone');
  }
  const [owner] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click(),
  ]);
  await expect(owner.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toBeVisible();
  const [login] = await Promise.all([
    owner.waitForEvent('popup'),
    owner.getByRole('button', { name: th('dphone:embedAuth.signIn') }).click(),
  ]);
  await expect.poll(() => login.isClosed()).toBe(true);
  await expect(owner.getByRole('status').first()).toHaveText(
    th('dphone:embedAuth.status.signed-in'),
  );
  await owner.getByRole('button', { name: th('workspace:media.check') }).click();
  const phone = owner.getByRole('region', { name: 'dphone' });
  await phone.getByRole('button', { name: th('dphone:accept') }).click();
  await expect(phone.getByRole('status', { name: 'dphone' })).toHaveText(th('dphone:phase.ACTIVE'));
  return { server, frame, owner, phone };
}

test('the owner keeps the call and the original lease when the CRM reloads, then can send wrap-up/activity back', async ({
  page,
  context,
}) => {
  const { server, frame, owner, phone } = await activeOwner(page);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  const timeOrigin = await owner.evaluate(() => performance.timeOrigin);
  const leases = server.leaseBodies.length;
  const checks = server.ownerPolicyChecks;
  server.state = 'ACTIVE';
  await page.reload();
  await expect(frame.getByRole('status')).toHaveText(th('dphone:embedOwner.connected'));
  await expect.poll(() => server.ownerPolicyChecks).toBeGreaterThan(checks);
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  expect(await owner.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
  expect(server.leaseBodies).toHaveLength(leases);
  expect(await dphoneFrame(page).evaluate(() => window.__dphoneEmbed?.auth)).toBeNull();
  await expect(phone.getByRole('status', { name: 'dphone' })).toHaveText(th('dphone:phase.ACTIVE'));
  const hostSurface = await page.evaluate(() =>
    JSON.stringify({
      html: document.documentElement.outerHTML,
      messages: (window as unknown as { __messages: unknown[] }).__messages,
      storage: { ...sessionStorage },
    }),
  );
  expect(hostSurface).not.toContain(ACCESS_TOKEN);
  expect(hostSurface).not.toContain(REFRESH_TOKEN);
  server.state = 'WRAPUP';
  await phone.getByRole('button', { name: th('dphone:hangup') }).click();
  await owner.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
  await owner.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect
    .poll(async () =>
      (await messages(page)).filter((message) => message.type === 'dphone.activity'),
    )
    .toHaveLength(1);
  expect(server.wrapups).toBe(1);
  await expect
    .poll(() =>
      owner.evaluate(() =>
        sessionStorage.getItem('dphone.embed.activity.demo.https://crm.example.test'),
      ),
    )
    .toBeNull();
  await owner.close();
  expect(context.pages()).toContain(page);
});

test('the owner starts no auth or lease when the server rejects a fresh policy', async ({
  page,
}) => {
  const { server, frame } = await setup(page, { ownerWindow: true });
  server.ownerAllowed = false;
  const [owner] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click(),
  ]);
  await expect.poll(() => server.ownerPolicyChecks).toBeGreaterThan(0);
  expect(server.leaseBodies).toHaveLength(0);
  await expect(owner.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toHaveCount(0);
  await owner.close();
});

test('a policy slower than the probe causes no overlapping attach that leaves the runtime unable to start', async ({
  page,
}) => {
  const { frame } = await setup(page, { ownerWindow: true });
  let checks = 0;
  await page.context().route('**/dphone/embed/owner-policy**', async (route) => {
    checks += 1;
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    await route.fulfill({ json: { allowed: true } });
  });
  const [owner] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click(),
  ]);
  await expect(owner.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toBeVisible();
  expect(checks).toBe(1);
  await owner.close();
});

test('an iframe reload within the same WindowProxy with no detach must re-check the policy', async ({
  page,
}) => {
  const { server, frame, owner } = await activeOwner(page);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  const checks = server.ownerPolicyChecks;
  await dphoneFrame(page).evaluate(() => {
    window.addEventListener('pagehide', (event) => event.stopImmediatePropagation(), {
      capture: true,
    });
    location.reload();
  });
  await expect.poll(() => server.ownerPolicyChecks).toBeGreaterThan(checks);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  await owner.close();
});

test('after the outer CRM that is already nested reloads, the new controller can connect to the original owner', async ({
  page,
}) => {
  const { server, frame, owner, phone } = await activeOwner(page, true);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  const leases = server.leaseBodies.length;
  await page.reload();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  expect(server.leaseBodies).toHaveLength(leases);
  await expect(phone.getByRole('status', { name: 'dphone' })).toHaveText(th('dphone:phase.ACTIVE'));
  await owner.close();
});

test('repeated reloads while waiting for the policy must not let an old result overwrite the new document', async ({
  page,
}) => {
  const { frame, owner } = await activeOwner(page);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  let capture!: (route: Route) => void;
  const pending = new Promise<Route>((resolve) => {
    capture = resolve;
  });
  let delay = true;
  await page.context().route('**/dphone/embed/owner-policy**', async (route) => {
    if (delay) {
      delay = false;
      capture(route);
      return;
    }
    await route.fulfill({ json: { allowed: true } });
  });
  await page.reload();
  const delayed = await pending;
  await page.reload();
  await delayed.fulfill({ json: { allowed: true } });
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  await owner.close();
});

test('after a rejected reattach the owner keeps talking, but the CRM cannot send commands', async ({
  page,
}) => {
  const { server, frame, owner, phone } = await activeOwner(page);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  const checks = server.ownerPolicyChecks;
  server.ownerAllowed = false;
  await page.reload();
  await expect.poll(() => server.ownerPolicyChecks).toBeGreaterThan(checks);
  await expect(frame.getByRole('status')).not.toContainText(th('dphone:embedOwner.connected'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  await expect(phone.getByRole('status', { name: 'dphone' })).toHaveText(th('dphone:phase.ACTIVE'));
  await page.evaluate(() =>
    (window as unknown as { __send(message: unknown): void }).__send({
      v: 1,
      type: 'dphone.call',
      requestId: 'denied',
      number: '1102',
    }),
  );
  await expect
    .poll(() => messages(page))
    .toContainEqual(
      expect.objectContaining({
        type: 'dphone.call.result',
        requestId: 'denied',
        status: 'unavailable',
      }),
    );
  expect(server.clickToCalls).toHaveLength(0);
  server.ownerAllowed = true;
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  await owner.close();
});

test('a repeated attach after a rejected policy: recovery must be able to reconnect without the call changing', async ({
  page,
}) => {
  const { server, frame, owner } = await activeOwner(page);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  server.ownerAllowed = false;
  const checks = server.ownerPolicyChecks;
  await owner.evaluate(() =>
    window.opener.postMessage({ channel: 'dphone.owner.v1', kind: 'probe' }, location.origin),
  );
  await expect.poll(() => server.ownerPolicyChecks).toBeGreaterThan(checks);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.disconnected'));
  server.ownerAllowed = true;
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  await owner.close();
});

test('revoking the origin closes the controller but the owner keeps the original SIP session', async ({
  page,
}) => {
  const { server, frame, owner, phone } = await activeOwner(page);
  const session = await owner.evaluate(() => window.__dcontactDphone?.sipSessionId());
  server.sendWorkspaceEvent?.({ type: 'embed.origin.revoked', origin: 'https://crm.example.test' });
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.revoked'));
  await expect(phone.getByRole('status', { name: 'dphone' })).toHaveText(th('dphone:phase.ACTIVE'));
  expect(await owner.evaluate(() => window.__dcontactDphone?.sipSessionId())).toBe(session);
  await owner.close();
});

test('a blocked popup shows the reason and does not request a lease', async ({ page }) => {
  await page.addInitScript(() => {
    window.open = () => null;
  });
  const { server, frame } = await setup(page, { ownerWindow: true });
  await frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.blocked'));
  expect(server.leaseBodies).toHaveLength(0);
});

test('the owner does not use the iframe original refresh token, and after closing the controller reports disconnected', async ({
  page,
}) => {
  const { server, frame } = await setup(page, { ownerWindow: true });
  await dphoneFrame(page).evaluate(() =>
    sessionStorage.setItem('dphone.embed.refresh.demo', 'legacy-iframe-refresh'),
  );
  const [owner] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click(),
  ]);
  await expect(owner.getByRole('status').first()).toHaveText(
    th('dphone:embedAuth.status.signed-out'),
  );
  expect(server.leaseBodies).toHaveLength(0);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  await owner.close();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.disconnected'));
});

test('#1340: an owner window reloaded after the CRM page reloaded has no opener, still starts, resumes its lease, and the launcher reattaches to it', async ({
  page,
}) => {
  const { server, frame, owner, phone } = await activeOwner(page);
  const lease = server.lease;
  expect(lease).toBeTruthy();
  const popups: unknown[] = [];
  page.on('popup', (popup) => popups.push(popup));
  server.state = 'NONE';
  // 1. the CRM page reloads: the iframe that opened the owner is gone
  await page.reload();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  // 2. the owner reloads while no opener exists
  await owner.reload();
  expect(await owner.evaluate(() => window.opener === null)).toBe(true);
  await expect(owner.getByRole('status').first()).toHaveText(
    th('dphone:embedAuth.status.signed-in'),
  );
  // while the lease comes back, no "start here" offer is made (it would be replaced a moment later)
  await expect(owner.getByRole('button', { name: th('workspace:lease.start') })).toHaveCount(0);
  // the leader election of the origin hands the reloaded page its turn after the old page's claim runs out
  await expect
    .poll(() => server.leaseBodies.filter((body) => body.resumeLeaseId === lease).length, {
      timeout: 20_000,
    })
    .toBeGreaterThan(0);
  expect(server.lease).toBe(lease);
  expect(await owner.evaluate(() => document.body.innerText.trim().length)).toBeGreaterThan(0);
  // 3. the launcher finds that window by itself instead of opening another one
  const checks = server.ownerPolicyChecks;
  await frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click();
  await expect.poll(() => server.ownerPolicyChecks).toBeGreaterThan(checks);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(popups).toHaveLength(0);
  // the window name is private to this tab and site, not a fixed word the CRM page could guess
  expect(
    await dphoneFrame(page).evaluate(
      () =>
        Object.entries(sessionStorage).find(([key]) =>
          key.startsWith('dphone-embed:owner-window'),
        )?.[1],
    ),
  ).toMatch(/^dphone-owner-[0-9a-f-]{36}$/);
  // no token ever reaches the CRM page
  const hostSurface = await page.evaluate(() =>
    JSON.stringify({
      html: document.documentElement.outerHTML,
      messages: (window as unknown as { __messages: unknown[] }).__messages,
      storage: { ...sessionStorage },
    }),
  );
  expect(hostSurface).not.toContain(ACCESS_TOKEN);
  expect(hostSurface).not.toContain(REFRESH_TOKEN);
  expect(phone).toBeDefined();
  await owner.close();
});

test('#1340: an owner that lost its stored identity renders nothing, and the button reopens it after the handshake times out', async ({
  page,
}) => {
  const { frame, owner } = await activeOwner(page);
  await page.reload();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  await owner.evaluate(() => sessionStorage.removeItem('dphone-embed:owner'));
  await owner.reload();
  await expect(owner.getByRole('status')).toHaveCount(0);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.disconnected'));
  // the first click only finds the blank window and, when it does not answer, asks for a new gesture to reopen it
  await frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.reopening'));
  const [fresh] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedOwner.reopen') }).click(),
  ]);
  await expect(fresh.getByRole('button', { name: th('dphone:embedAuth.signIn') })).toBeVisible();
  await expect.poll(() => owner.isClosed()).toBe(true);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  await fresh.close();
});

test('#1340: an owner window that went to another site can be opened again', async ({ page }) => {
  const { frame, owner } = await activeOwner(page);
  await page
    .context()
    .route('https://elsewhere.example.test/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>x</title>' }),
    );
  owner.on('dialog', (dialog) => void dialog.accept());
  // a navigation by the page itself (a followed link): the launcher keeps its handle on the window
  await Promise.all([
    owner.waitForURL('https://elsewhere.example.test/'),
    owner.evaluate(() => location.assign('https://elsewhere.example.test/')),
  ]);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.disconnected'));
  await frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.reopening'));
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('button', { name: th('dphone:embedOwner.reopen') }).click(),
  ]);
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  await expect.poll(() => owner.isClosed()).toBe(true);
  await popup.close();
});

test('#1340: after a CRM reload, an owner window on another origin is left alone and a new one opens', async ({
  page,
}) => {
  const { frame, owner } = await activeOwner(page);
  const elsewhere = 'http://127.0.0.1:4999/';
  await page
    .context()
    .route(`${elsewhere}**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>x</title>' }),
    );
  owner.on('dialog', (dialog) => void dialog.accept());
  await Promise.all([
    owner.waitForURL(elsewhere),
    owner.evaluate((url) => location.assign(url), elsewhere),
  ]);
  await page.reload();
  const popups: unknown[] = [];
  page.on('popup', (popup) => popups.push(popup));
  await frame.getByRole('button', { name: th('dphone:embedOwner.open') }).click();
  // the browser dropped the window name with the other origin, or the name is still there and is given up
  const reopen = frame.getByRole('button', { name: th('dphone:embedOwner.reopen') });
  await expect.poll(async () => popups.length + (await reopen.count())).toBeGreaterThan(0);
  if (await reopen.isVisible()) await reopen.click();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  expect(owner.url()).toBe(elsewhere);
});

test('#1340: an owner for an origin the allowlist no longer holds does not start on its stored identity', async ({
  page,
}) => {
  const { frame, owner } = await activeOwner(page);
  await page.reload();
  await expect(frame.getByRole('status')).toContainText(th('dphone:embedOwner.connected'));
  await owner.evaluate(() =>
    sessionStorage.setItem(
      'dphone-embed:owner',
      JSON.stringify({ tenant: 'demo', hostOrigin: 'https://evil.example.test' }),
    ),
  );
  await owner.reload();
  await expect(owner.getByRole('status')).toHaveCount(0);
  await owner.close();
});
