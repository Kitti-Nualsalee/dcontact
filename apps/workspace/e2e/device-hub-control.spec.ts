import { expect, test, type Page } from '@playwright/test';
import { th } from './catalog';

/** #1186 (ADR-041): the server, not the build, decides whether Workspace only controls the Agent's D-Phone */
async function openAgent(page: Page) {
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ status: 404 }));
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
}
const DEVICES = '**/api/v1/workspace/agent/voice-devices';
const list = { devices: [], attachedDeviceId: null, leaseId: null, simulatorEnabled: false };

test('#1186 with Device Hub on, Workspace waits for the answer and then shows the Hub controls', async ({
  page,
}) => {
  let up = false;
  await page.route(DEVICES, (route) => route.fulfill(up ? { json: list } : { status: 503 }));
  await openAgent(page);
  await expect(page.getByText(th('workspace:phoneControl.title'))).toBeVisible();
  await expect(page.locator('audio')).toHaveCount(0);
  up = true;
  await expect(page.getByText(th('workspace:phoneControl.title'))).toBeHidden();
  await expect(page.locator('[data-phone-control="device-hub"]')).toHaveCount(1);
});

test('#1186 with Device Hub off, the phone of the build stays', async ({ page }) => {
  await page.route(DEVICES, (route) => route.fulfill({ status: 404 }));
  await openAgent(page);
  await expect(page.locator('[data-phone-control="browser"]')).toHaveCount(1);
});

test('#1186 trouble that stays is told apart and can be tried again by hand', async ({ page }) => {
  let answer: 'offline' | 'proxy page' | 'hub' = 'offline';
  await page.route(DEVICES, (route) =>
    answer === 'offline'
      ? route.abort()
      : route.fulfill(answer === 'hub' ? { json: list } : { body: '<!doctype html>' }),
  );
  await openAgent(page);
  await expect(page.getByText(th('workspace:phoneControl.unreachable'))).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('[data-phone-control]')).toHaveCount(0);
  answer = 'proxy page';
  await page.getByRole('button', { name: th('workspace:phoneControl.retry') }).click();
  await expect(page.getByText(th('workspace:phoneControl.refused'))).toBeVisible({
    timeout: 15_000,
  });
  answer = 'hub';
  await page.getByRole('button', { name: th('workspace:phoneControl.retry') }).click();
  await expect(page.locator('[data-phone-control="device-hub"]')).toHaveCount(1);
});

test('#1186 the answer is kept: no second question and the same page after a view switch', async ({
  page,
}) => {
  let asked = 0;
  let hub = false;
  await page.route(DEVICES, (route) => {
    asked += 1;
    return route.fulfill(hub ? { json: list } : { status: 403 });
  });
  await openAgent(page);
  const workspace = page.locator('[data-phone-control="browser"]');
  await expect(workspace).toHaveCount(1);
  // StrictMode mounts twice in development, so the first question may have been sent twice
  const before = asked;
  hub = true;
  await workspace.evaluate((element) => element.setAttribute('data-same', ''));
  for (const search of ['?tenant=demo&authHarness=1&view=supervisor', '?tenant=demo&authHarness=1'])
    await page.evaluate((next) => {
      window.history.pushState(null, '', next);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, search);
  await expect(page.locator('[data-phone-control="browser"][data-same]')).toHaveCount(1);
  expect(asked).toBe(before);
});
