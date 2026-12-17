import { expect, test } from '@playwright/test';
import { th } from './catalog';

/**
 * #1158 (ADR-041): switching between the agent and supervisor views keeps the document,
 * so the softphone, the work-session lease and the token in memory are not lost.
 */
test('#1158 the supervisor and agent views switch in place, also with back and forward', async ({
  page,
}) => {
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ status: 404 }));
  let snapshots = 0;
  await page.clock.install();
  await page.route('**/api/v1/workspace/supervisor/snapshot', (route) => {
    snapshots += 1;
    return route.fulfill({
      json: { sequence: 1, agents: [], queues: [], interactions: [], audit: [] },
    });
  });
  await page.goto('/?authHarness=1&tenant=demo&view=supervisor');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();
  // a marker on window survives only if the document is never replaced
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));

  await page
    .getByRole('button', { name: th('supervisor:legacy.agentWorkspace'), exact: true })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo$/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeHidden();
  // the hidden supervisor view stops polling
  const whileHidden = snapshots;
  await page.clock.runFor(16_000);
  expect(snapshots).toBe(whileHidden);

  await page.goBack();
  await expect(page).toHaveURL(/view=supervisor/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();

  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeHidden();
  expect(await page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument)).toBe(true);
});

test('#1158 opened at #chat: after the agent view is live, chat opens over it without unmounting it', async ({
  page,
}) => {
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/v1/workspace/supervisor/snapshot', (route) =>
    route.fulfill({ json: { sequence: 1, agents: [], queues: [], interactions: [], audit: [] } }),
  );
  await page.goto('/?authHarness=1&tenant=demo#chat');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await page.evaluate(() => {
    window.history.pushState(null, '', '/?authHarness=1&tenant=demo&view=supervisor');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page
    .getByRole('button', { name: th('supervisor:legacy.agentWorkspace'), exact: true })
    .click();
  const liveWork = page.getByRole('heading', { name: 'Agent Workspace', exact: true });
  await expect(liveWork).toBeVisible();
  const handle = await liveWork.elementHandle();
  await page.evaluate(() => {
    window.location.hash = '#chat';
  });
  await expect(liveWork).toBeHidden();
  expect(await handle!.evaluate((element) => element.isConnected)).toBe(true);
});

test('#1158 Console links switch view or open chat in place and are answered; other senders and tenants are ignored', async ({
  page,
  context,
}) => {
  await context.route('http://localhost:5174/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>Console stub</title><script>window.answers = [];' +
        "addEventListener('message', (e) => answers.push({ origin: e.origin, data: e.data }));</script>",
    }),
  );
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/v1/workspace/supervisor/snapshot', (route) =>
    route.fulfill({ json: { sequence: 1, agents: [], queues: [], interactions: [], audit: [] } }),
  );
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  const origin = new URL(page.url()).origin;
  const link = (path: string) => ({ type: 'dcontact.live-window.open', href: `${origin}${path}` });

  // the same message from a sender that is not Console (here Workspace's own origin) changes nothing
  await page.evaluate(
    (data) => window.postMessage(data, window.location.origin),
    link('/?authHarness=1&tenant=demo&view=supervisor'),
  );

  const [consoleWindow] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => void window.open('http://localhost:5174/?tenant=demo', 'console-stub')),
  ]);
  await consoleWindow.waitForLoadState();
  const send = (data: object) =>
    consoleWindow.evaluate(({ data, target }) => window.opener.postMessage(data, target), {
      data,
      target: origin,
    });
  const answers = () =>
    consoleWindow.evaluate(
      () => (window as unknown as { answers: Array<{ origin: string; data: unknown }> }).answers,
    );
  await expect(page).not.toHaveURL(/view=supervisor/);

  // another tenant: not for this window, nothing changes, Console is told it was not handled
  await send(link('/?authHarness=1&tenant=other&view=supervisor'));
  await expect.poll(async () => (await answers()).length).toBe(1);
  expect((await answers())[0]).toEqual({
    origin,
    data: { type: 'dcontact.live-window.ack', handled: false },
  });
  await expect(page).not.toHaveURL(/view=supervisor|tenant=other/);

  await send(link('/?authHarness=1&tenant=demo&view=supervisor'));
  await expect(page).toHaveURL(/view=supervisor/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();

  // chat from the supervisor view: back to the agent view with the chat panel
  await send(link('/?authHarness=1&tenant=demo#chat'));
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#chat$/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeHidden();
  await expect.poll(async () => (await answers()).length).toBe(3);

  // #1187 U7.1: "Back to workspace" leaves the page and panel as they are
  await send({ ...link('/?authHarness=1&tenant=demo&view=supervisor'), resume: true });
  await expect.poll(async () => (await answers()).length).toBe(4);
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#chat$/);
  expect(await page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument)).toBe(true);
});
