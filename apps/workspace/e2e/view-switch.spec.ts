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
