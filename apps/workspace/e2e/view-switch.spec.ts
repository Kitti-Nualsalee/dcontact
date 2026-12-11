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

test('#1158 a Console link switches this window to the supervisor view in place; other origins are ignored', async ({
  page,
  context,
}) => {
  await context.route('http://localhost:5174/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Console stub</title>' }),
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
  const link = {
    type: 'dcontact.live-window.open',
    href: `${origin}/?authHarness=1&tenant=demo&view=supervisor`,
  };

  // a page of another origin sends the same message: nothing happens
  await page.evaluate((data) => window.postMessage(data, window.location.origin), link);
  await page.waitForTimeout(200);
  await expect(page).not.toHaveURL(/view=supervisor/);

  // the Console window (its own origin) sends the link
  const [consoleWindow] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => void window.open('http://localhost:5174/?tenant=demo', 'console-stub')),
  ]);
  await consoleWindow.waitForLoadState();
  await consoleWindow.evaluate(({ data, target }) => window.opener.postMessage(data, target), {
    data: link,
    target: origin,
  });
  await expect(page).toHaveURL(/view=supervisor/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();
  expect(await page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument)).toBe(true);
});
