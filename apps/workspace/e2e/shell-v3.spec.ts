import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { th } from './catalog';
import { thRegExp } from './locale-match';
import { bothLocales } from './locale-match';

/**
 * #1158 U2 (ADR-041): with `ui.shell.v3` the Workspace navigates by hash routes (`#/work`, `#/chat`, `#/team/live`)
 * in the same document; the live work stays mounted under every route
 */
test.use({ locale: 'th-TH' });

const app = (id: string, labelKey: string, path: string) => ({
  id,
  groupId: 'live',
  labelKey,
  hostApp: 'workspace',
  path,
});
const area = (id: string, appId: string) => ({
  id,
  labelKey: `navigation.areas.${id}`,
  sections: [{ id: 'work', labelKey: 'navigation.sections.work', items: [{ appId }] }],
});

function navigation(features: { shellV2: boolean; shellV3: boolean }) {
  return {
    groups: [{ id: 'live', labelKey: 'navigation.groups.live' }],
    apps: [
      app('agent-workspace', 'navigation.apps.agentWorkspace', '/'),
      app('internal-chat', 'navigation.apps.internalChat', '/#chat'),
      app('supervisor-workspace', 'navigation.apps.supervisorWorkspace', '/?view=supervisor'),
    ],
    areas: [
      area('workspace', 'agent-workspace'),
      area('internal-chat', 'internal-chat'),
      area('supervisor', 'supervisor-workspace'),
    ],
    workspaceRail: [
      { id: 'work', labelKey: 'navigation.rail.work', items: [{ appId: 'agent-workspace' }] },
      { id: 'chat', labelKey: 'navigation.rail.chat', items: [{ appId: 'internal-chat' }] },
      {
        id: 'team',
        labelKey: 'navigation.rail.team',
        items: [{ appId: 'supervisor-workspace' }],
      },
    ],
    pins: { appIds: [], source: 'SYSTEM', revision: 0 },
    limits: { maxPins: 15 },
    features,
  };
}

async function mockApis(page: Page, features: { shellV2: boolean; shellV3: boolean }) {
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ status: 200, json: navigation(features) }),
  );
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      status: 200,
      json: {
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'AVAILABLE',
        },
        interaction: null,
      },
    }),
  );
  await page.route('**/api/v1/workspace/supervisor/snapshot', (route) =>
    route.fulfill({ json: { sequence: 1, agents: [], queues: [], interactions: [], audit: [] } }),
  );
}

const rail = (page: Page) =>
  page.getByRole('navigation', { name: new RegExp(bothLocales('ui:shell.mainNav')) });

test('#1158 U2 v3: rail links write routes, the live work stays mounted and the document is never replaced', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const liveWork = page.getByRole('heading', { name: 'Agent Workspace', exact: true });
  await expect(liveWork).toBeVisible();
  const handle = await liveWork.elementHandle();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.chat') })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#\/chat$/);
  await expect(liveWork).toBeHidden();

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.team') })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo&view=supervisor#\/team\/live$/);

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.work') })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#\/work$/);
  await expect(liveWork).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/#\/team\/live$/);
  await page.goBack();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(liveWork).toBeHidden();

  expect(await handle!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
});

test('#1158 U2 v3: links from before (#chat, ?view=supervisor) still open the right place', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.goto('/?authHarness=1&tenant=demo#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();

  await page.goto('/?authHarness=1&tenant=demo&view=supervisor');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();
  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.chat') })
    .click();
  // a panel opens over the view the user is on
  await expect(page).toHaveURL(/view=supervisor#\/chat$/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeHidden();
});

test('#1158 U2 flags off: the old screen, no rail and no route is written', async ({ page }) => {
  await mockApis(page, { shellV2: false, shellV3: false });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somchai Jaidee')).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\?tenant=demo$/);
});

test('#1158 U2 v3: the tier-2 menu follows the rail, folds and remembers it; More opens in place', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    body.apps.push({
      id: 'journeys',
      groupId: 'live',
      labelKey: 'navigation.apps.journeys',
      hostApp: 'console',
      path: '/?view=journeys',
    });
    body.workspaceRail.push({
      id: 'more',
      labelKey: 'navigation.rail.more',
      items: [{ appId: 'journeys' }],
    });
    return route.fulfill({ status: 200, json: body });
  });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const menu = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.work') });
  await expect(
    menu.getByRole('link', { name: thRegExp('common:navigation.apps.agentWorkspace') }),
  ).toHaveAttribute('aria-current', 'page');

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.more') })
    .click();
  const more = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.more') });
  await expect(
    more.getByRole('link', { name: thRegExp('common:navigation.apps.journeys') }),
  ).toHaveAttribute('target', /^dcontact-console\|/);
  // More does not leave the page: the live work is still the page under it
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo$/);
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();

  await more.getByRole('button', { name: th('ui:shell.collapseMenu') }).click();
  await expect(more.getByRole('button', { name: th('ui:shell.expandMenu') })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  expect(await page.evaluate(() => localStorage.getItem('dcontact.workspace.menu'))).toBe(
    'collapsed',
  );
});
