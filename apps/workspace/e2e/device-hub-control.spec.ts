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
  let asked = 0;
  await page.route(DEVICES, (route) => {
    asked += 1;
    return route.fulfill({ status: 404 });
  });
  await openAgent(page);
  await expect(page.locator('[data-phone-control="browser"]')).toHaveCount(1);
  expect(asked).toBe(1);
});
