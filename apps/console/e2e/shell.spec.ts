import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { homeNavigation } from './support/home-navigation.js';
import { mockEmptyJourneyList } from './support/journey-list-mock.js';
import { th } from './support/catalog';

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * D1.13 (#452): the Console flag `ui.shell.v2` — the Navigation API is mocked with page.route
 * the Journeys page content is not this test's target (really moved in D1.14), so axe checks only the shell parts
 */
test.use({ locale: 'th-TH' });

function navigation(shellV2: boolean) {
  return {
    groups: [
      { id: 'live', labelKey: 'navigation.groups.live' },
      { id: 'automation', labelKey: 'navigation.groups.automation' },
      { id: 'quality', labelKey: 'navigation.groups.quality' },
    ],
    apps: [
      {
        id: 'agent-workspace',
        groupId: 'live',
        labelKey: 'navigation.apps.agentWorkspace',
        hostApp: 'workspace',
        path: '/',
      },
      {
        id: 'journeys',
        groupId: 'automation',
        labelKey: 'navigation.apps.journeys',
        hostApp: 'console',
        path: '/?view=journeys',
      },
      {
        id: 'contact-governance',
        groupId: 'quality',
        labelKey: 'navigation.apps.contactGovernance',
        hostApp: 'console',
        path: '/?view=governance',
      },
    ],
    // #651: work areas on the rail + submenu (the server already filtered by role/plan)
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
      {
        id: 'journeys',
        labelKey: 'navigation.areas.journeys',
        sections: [
          { id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'journeys' }] },
        ],
      },
      {
        id: 'governance',
        labelKey: 'navigation.areas.governance',
        sections: [
          {
            id: 'work',
            labelKey: 'navigation.sections.work',
            items: [{ appId: 'contact-governance' }],
          },
        ],
      },
    ],
    pins: { appIds: ['agent-workspace', 'journeys'], source: 'SYSTEM', revision: 0 },
    limits: { maxPins: 15 },
    features: { shellV2 },
  };
}

async function mockNavigation(page: Page, response: { status: number; body?: unknown }) {
  // the Journeys page must get a (empty) list, otherwise the page content errors by itself — unrelated to the shell
  await mockEmptyJourneyList(page);
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ status: response.status, json: response.body ?? { code: 'INTERNAL' } }),
  );
}

const rail = (page: Page) => page.getByRole('navigation', { name: th('ui:shell.mainNav') });

test('#860: the customer menu per the registry works by keyboard and can switch language on a narrow screen', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mockNavigation(page, { status: 200, body: homeNavigation(['admin']) });
  await page.goto('/?view=journeys&tenant=demo');
  await page.getByRole('button', { name: th('ui:shell.openNavigation') }).click();
  const customers = rail(page).getByRole('link', { name: th('common:navigation.areas.customers') });
  await expect(customers).toBeVisible();
  await customers.focus();
  await expect(customers).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: th('ui:shell.openNavigation') }).click();
  await expect(customers).toHaveAttribute('aria-current', 'page');
  const subnav = page.getByRole('navigation', { name: th('common:navigation.areas.customers') });
  await expect(
    subnav.getByRole('link', { name: th('common:navigation.apps.customerOverview') }),
  ).toBeVisible();
  await expect(
    subnav.getByRole('link', { name: th('common:navigation.apps.customerRules') }),
  ).toBeVisible();
  await expect(
    subnav.getByRole('link', { name: th('common:navigation.apps.customerActivity') }),
  ).toBeVisible();
  await expect(
    subnav.getByRole('link', { name: th('common:navigation.apps.customerTags') }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(
    page.getByRole('navigation', { name: 'Customers' }).getByRole('link', { name: 'Data rules' }),
  ).toBeVisible();
});

test('#860: a Supervisor sees only the customer pages the server sends', async ({ page }) => {
  await mockNavigation(page, { status: 200, body: homeNavigation(['supervisor']) });
  await page.goto('/?view=journeys&tenant=demo');
  await rail(page)
    .getByRole('link', { name: th('common:navigation.areas.customers') })
    .click();
  const subnav = page.getByRole('navigation', { name: th('common:navigation.areas.customers') });
  await expect(subnav.getByRole('link')).toHaveCount(1);
  await expect(
    subnav.getByRole('link', { name: th('common:navigation.areas.customers') }),
  ).toBeVisible();
});

test('the breadcrumb of a page with no specific form uses area / app per the menu, not Governance', async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: homeNavigation(['agent']) });
  for (const [view, area, app] of [
    ['team-cases', th('common:navigation.areas.cases'), th('common:navigation.apps.teamCases')],
    [
      'agent-history',
      th('common:navigation.areas.history'),
      th('common:navigation.apps.agentHistory'),
    ],
  ]) {
    await page.goto(`/?view=${view}&tenant=demo`);
    const breadcrumb = page
      .locator('#dc-main')
      .getByRole('navigation', { name: th('ui:shell.breadcrumb') });
    await expect(breadcrumb).toContainText(area);
    await expect(breadcrumb.locator('[aria-current=page]')).toHaveText(app);
    await expect(breadcrumb).not.toContainText('Governance');
  }
});

test('flag off → no rail, and a page not yet moved does not load the shell tokens', async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: navigation(false) });
  await page.goto('/?view=journeys&tenant=demo');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#root')).not.toBeEmpty();
  await expect(rail(page)).toHaveCount(0);

  // D1.14: the Journeys page moved to tokens in both flag states — a page not yet moved must not get tokens
  await page.goto('/?view=i18n');
  await expect(page.getByTestId('language-label')).toBeVisible();
  const brand = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--dc-brand-700'),
  );
  expect(brand).toBe('');
});

test('#1158 a top-bar link into the open Workspace window hands it the link without reloading it, and says where it is once it answers', async ({
  page,
  context,
}) => {
  await context.route('http://localhost:5173/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>Workspace stub</title><script>window.received = []; window.answer = false;' +
        "addEventListener('message', (e) => { received.push({ origin: e.origin, data: e.data });" +
        " if (answer) e.source.postMessage({ type: 'dcontact.live-window.ack', handled: true }, e.origin); });</script>",
    }),
  );
  await mockNavigation(page, { status: 200, body: navigation(true) });
  // the Journeys content is not under test: answer its API with an error so the page stays on its error state
  await page.route('**/api/v1/journey-authoring/**', (route) =>
    route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }),
  );
  await page.goto('/?view=journeys&tenant=demo');
  const workspace = page.locator('header').getByRole('link', { name: /^Workspace/ });
  await expect(workspace).toBeVisible();
  const name = await workspace.getAttribute('target');
  // the live Workspace window, opened earlier from this Console, holds in-page state (a call) that a reload would drop
  const [live] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(
      (target) => void window.open('http://localhost:5173/?tenant=demo', target!),
      name,
    ),
  ]);
  await live.waitForLoadState();
  await live.evaluate(() => Object.assign(window, { liveState: 'kept' }));
  const received = () =>
    live.evaluate(
      () => (window as unknown as { received: Array<{ origin: string; data: unknown }> }).received,
    );
  const notice = page.getByText(th('common:shell.liveWindowFocused'));
  // the named window does not answer (a sign-in page, another site): no claim that Workspace got the link
  await workspace.click();
  await expect.poll(async () => (await received()).length).toBe(1);
  await expect(notice).toHaveCount(0);
  // Workspace answers: the browser may leave its tab behind, so Console says where it is, once however often clicked
  await live.evaluate(() => Object.assign(window, { answer: true }));
  await workspace.click();
  await workspace.click();
  await expect.poll(async () => (await received()).length).toBe(3);
  await expect(notice).toHaveCount(1);
  expect(context.pages()).toHaveLength(2);
  expect(await live.evaluate(() => (window as unknown as { liveState?: string }).liveState)).toBe(
    'kept',
  );
  // the link goes to Workspace's origin only, and Workspace sees it came from Console
  expect((await received()).at(-1)).toEqual({
    origin: new URL(page.url()).origin,
    data: {
      type: 'dcontact.live-window.open',
      href: 'http://localhost:5173/?tenant=demo',
    },
  });
});

test('Navigation API fails → return to the original page (fail-safe)', async ({ page }) => {
  await mockNavigation(page, { status: 500 });
  await page.goto('/?view=journeys&tenant=demo');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#root')).not.toBeEmpty();
  await expect(rail(page)).toHaveCount(0);
});

test('flag on → the shell wraps Journeys: rail, SubNav, top bar, and cross-app links hold only path + tenant', async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo');
  await expect(rail(page)).toBeVisible();
  await expect(rail(page).getByRole('link', { name: 'Journeys' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // #758: the live-system entry is in the top bar; #1158 it opens the one Workspace window with the tenant
  const workspace = page.locator('header').getByRole('link', { name: /^Workspace/ });
  await expect(workspace).toHaveAttribute('href', 'http://localhost:5173/?tenant=demo');
  await expect(workspace).toHaveAttribute('target', 'dcontact-workspace|localhost:5173|demo');
  await expect(rail(page).locator('a[data-area=workspace]')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Journeys' })).toBeVisible(); // SubNav
  await expect(page.getByRole('navigation', { name: th('ui:shell.breadcrumb') })).toContainText(
    th('common:navigation.groups.automation'),
  );
  await expect(
    page.locator('header').getByRole('navigation', { name: th('ui:shell.breadcrumb') }),
  ).toHaveCount(0);
  const breadcrumb = page
    .locator('#dc-main')
    .getByRole('navigation', { name: th('ui:shell.breadcrumb') });
  await expect(breadcrumb).toBeVisible();
  await expect(breadcrumb.locator('[aria-current=page]')).toHaveText('Journeys');

  const axe = await new AxeBuilder({ page }).include('nav').include('header').analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
});

test('flag on → switching language in the top bar changes the shell labels immediately without reload', async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo');
  const origin = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole('button', { name: 'English' }).click();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Workspace/ })).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
});

/**
 * #588: user menu — the harness user is "Console Tester" (admin + offline_access)
 * and sign-outs are counted in `__signOuts`
 */
const userMenu = (page: Page) =>
  page.getByRole('button', { name: th('ui:userMenu.open', { name: 'Console Tester' }) });

test('flag off → no user menu', async ({ page }) => {
  await mockNavigation(page, { status: 200, body: navigation(false) });
  await page.goto('/?view=journeys&tenant=demo');
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await expect(userMenu(page)).toHaveCount(0);
});

test('flag on → the user menu shows name/organization/role, has no link elsewhere, and can sign out', async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo');
  await expect(rail(page)).toBeVisible();
  await userMenu(page).click();
  const menu = page.getByRole('menu');
  await expect(menu).toHaveAccessibleName(
    new RegExp(
      `Console Tester.*console-e2e@demo\\.example.*${escapeRegExp(th('ui:userMenu.organization', { organization: 'demo' }))}.*${escapeRegExp(th('ui:userMenu.roles.admin'))}`,
    ),
  );
  await expect(page.getByText('offline_access')).toHaveCount(0);
  // AC5 (#598): "My account" points only to the D-Contact Console page (same tab) + sign out
  await expect(menu.getByRole('menuitem')).toHaveCount(2);
  await expect(menu.getByRole('menuitem', { name: th('ui:userMenu.account') })).toHaveAttribute(
    'href',
    '/?view=account&tenant=demo',
  );
  await expect(page.locator('[data-trigger=MenuTrigger]').getByRole('link')).toHaveCount(0);

  const axe = await new AxeBuilder({ page }).include('header').analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);

  await page.getByRole('menuitem', { name: th('ui:userMenu.signOut') }).click();
  expect(await page.evaluate(() => (window as { __signOuts?: number }).__signOuts ?? 0)).toBe(1);
});

test('#588: sign-out fails → the user is notified, not silently swallowed', async ({ page }) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo&signout=fail');
  await userMenu(page).click();
  await page.getByRole('menuitem', { name: th('ui:userMenu.signOut') }).click();
  await expect(page.getByText(th('common:shell.signOutFailed'))).toBeVisible();
});

/**
 * #651: Rail menu system (work areas) + a submenu driven by data from the Navigation API
 */
test("#651: the rail shows the permitted work areas in the server's order and selects the current area", async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo');
  const links = rail(page).locator('a[data-area]');
  await expect(links).toHaveCount(2);
  expect(await links.evaluateAll((els) => els.map((el) => el.getAttribute('data-area')))).toEqual([
    'journeys',
    'governance',
  ]);
  await expect(rail(page).locator('a[aria-current=page]')).toHaveAttribute('data-area', 'journeys');
  // an area button within the same app = a relative link to the area's first item
  await expect(rail(page).locator('a[data-area=governance]')).toHaveAttribute(
    'href',
    '/?view=governance&tenant=demo',
  );
  // an area the user has no permission for (not in the response) must not be on the rail
  await expect(rail(page).locator('a[data-area=integrations]')).toHaveCount(0);
});

test('#758: the submenu shows only the current area, with no pins inserted from other areas', async ({
  page,
}) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo');
  const sub = page.getByRole('navigation', { name: 'Journeys' });
  await expect(sub).toBeVisible();
  await expect(sub.getByText(th('common:shell.pinned'))).toHaveCount(0);
  await expect(
    sub.getByText(th('common:shell.journeys.sectionWork'), { exact: true }),
  ).toBeVisible();
  await expect(sub.getByRole('link', { name: 'Journeys' }).first()).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(
    sub.getByRole('link', {
      name: new RegExp(escapeRegExp(th('common:navigation.apps.agentWorkspace'))),
    }),
  ).toHaveCount(0);
});

test('#651: the area rail and submenu pass axe in both Thai and English', async ({ page }) => {
  await mockNavigation(page, { status: 200, body: navigation(true) });
  await page.goto('/?view=journeys&tenant=demo');
  for (const language of ['TH', 'EN']) {
    await page
      .getByRole('button', {
        name: language === 'TH' ? th('ui:shell.languageNames.th') : 'English',
      })
      .click();
    const axe = await new AxeBuilder({ page }).include('nav').analyze();
    expect(
      axe.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => v.id),
    ).toEqual([]);
  }
});

test("#651: an older API that does not send areas → the rail uses the app's original pins, and has a single submenu item for this app", async ({
  page,
}) => {
  const { areas: _areas, ...legacy } = navigation(true);
  void _areas;
  await mockNavigation(page, { status: 200, body: legacy });
  await page.goto('/?view=journeys&tenant=demo');
  await expect(rail(page).locator('a[data-area]')).toHaveCount(0);
  await expect(rail(page).getByRole('link', { name: 'Journeys' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByRole('navigation', { name: 'Journeys' })).toBeVisible();
});

for (const width of [390, 768, 1440]) {
  test(`#861: Console header and navigation at ${width}px in both TH/EN`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockNavigation(page, { status: 200, body: homeNavigation(['admin']) });
    await page.goto('/?view=journeys&tenant=demo');
    for (const language of [th('ui:shell.languageNames.th'), 'English']) {
      await page.getByRole('button', { name: language, exact: true }).click();
      const user = page.getByRole('button', {
        name: new RegExp(`${escapeRegExp(th('ui:userMenu.open', { name: '' }).trim())}|User menu`),
      });
      await expect(user).toBeInViewport({ ratio: 1 });
      await user.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(user).toBeFocused();
      if (width <= 768) {
        await expect(
          page.getByRole('navigation', {
            name: new RegExp(`${escapeRegExp(th('ui:shell.mainNav'))}|Main navigation`),
          }),
        ).toBeHidden();
        const trigger = page.getByRole('button', {
          name: new RegExp(`${escapeRegExp(th('ui:shell.openNavigation'))}|Open navigation`),
        });
        await trigger.click();
        await expect(
          page.getByRole('navigation', {
            name: new RegExp(`${escapeRegExp(th('ui:shell.mainNav'))}|Main navigation`),
          }),
        ).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
      }
      await page.screenshot({
        path: test
          .info()
          .outputPath(`console-${width}-${language === 'English' ? 'en' : 'th'}.png`),
        fullPage: true,
      });
    }
  });
}

test.describe('#1187 U7.1 the management center (ui.shell.v3)', () => {
  const center = (roles = ['admin']) => homeNavigation(roles, true, null, true);

  test('names itself, lists only the management areas, and links back to the Workspace', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockNavigation(page, { status: 200, body: center() });
    await page.goto('/?view=journeys&tenant=demo');
    await expect(page).toHaveTitle(th('common:shell.managementCenterTitle'));
    await expect(
      page.getByRole('banner').getByText(th('common:shell.managementCenter'), { exact: true }),
    ).toBeVisible();
    const labels = await rail(page).getByRole('link').allInnerTexts();
    expect(labels.map((label) => label.trim())).toEqual(
      center().managementAreas.map((area) => th(`common:${area.labelKey}`)),
    );
    for (const live of ['workspace', 'supervisor'])
      await expect(
        rail(page).getByRole('link', { name: th(`common:navigation.areas.${live}`), exact: true }),
      ).toHaveCount(0);
    const back = page.getByRole('link', {
      name: new RegExp(`^${escapeRegExp(th('common:shell.backToWorkspace'))}`),
    });
    await expect(back).toHaveAttribute('target', /^dcontact-workspace\|/);
    // an open Workspace keeps the page it shows
    await expect(back).toHaveAttribute('data-live-window-resume', '');
  });

  test('a page shows its area in the menu and in the breadcrumb', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockNavigation(page, { status: 200, body: center() });
    await page.goto('/?view=customer-tags&tenant=demo');
    const area = th('common:navigation.areas.customers');
    await expect(rail(page).getByRole('link', { name: area, exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(
      page.getByRole('navigation', { name: th('ui:shell.breadcrumb') }).getByRole('listitem'),
    ).toHaveText([area, th('common:navigation.apps.customerTags')]);
  });

  test('v3 without v2 is enough for the management center', async ({ page }) => {
    await mockNavigation(page, { status: 200, body: homeNavigation(['admin'], false, null, true) });
    await page.goto('/?view=journeys&tenant=demo');
    await expect(page).toHaveTitle(th('common:shell.managementCenterTitle'));
  });

  test('an Agent has no management center: Home still lists the pages they can open', async ({
    page,
  }) => {
    await mockNavigation(page, { status: 200, body: center(['agent']) });
    await page.goto('/?view=home&tenant=demo');
    await expect(
      page
        .getByRole('main')
        .getByRole('link', { name: new RegExp(escapeRegExp(th('home:names.agent-workspace'))) }),
    ).toBeVisible();
    await expect(page.getByText(th('home:empty'))).toHaveCount(0);
    await expect(
      page.getByRole('banner').getByText(th('common:shell.managementCenter'), { exact: true }),
    ).toHaveCount(0);
  });

  test('a page of the shift opened by a link keeps its own menu though the rail does not list it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockNavigation(page, { status: 200, body: center(['supervisor']) });
    await page.goto('/?view=team-history&tenant=demo');
    await expect(
      page.getByRole('link', { name: th('common:navigation.apps.teamHistory'), exact: true }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(rail(page).locator('[aria-current="page"]')).toHaveCount(0);
  });

  test('Home lists the same areas and names as the menu, without the pages of the shift', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockNavigation(page, { status: 200, body: center() });
    await page.goto('/?view=home&tenant=demo');
    await expect(page.getByRole('main').getByRole('heading', { level: 3 })).toHaveText(
      center()
        .managementAreas.filter((area) => area.id !== 'home')
        .map((area) => th(`common:${area.labelKey}`)),
    );
    for (const app of ['agentWorkspace', 'supervisorWorkspace', 'teamHistory'])
      await expect(
        page.getByText(th(`common:navigation.apps.${app}`), { exact: true }),
      ).toHaveCount(0);
  });

  test('passes axe', async ({ page }) => {
    await mockNavigation(page, { status: 200, body: center() });
    await page.goto('/?view=journeys&tenant=demo');
    await expect(rail(page)).toBeVisible();
    const result = await new AxeBuilder({ page }).include('header').include('nav').analyze();
    expect(result.violations).toEqual([]);
  });

  test('an API that does not send the management menu keeps the v2 rail', async ({ page }) => {
    const { managementAreas: _omitted, ...body } = center();
    await mockNavigation(page, { status: 200, body });
    await page.goto('/?view=journeys&tenant=demo');
    const first = body.areas.find((area) => !['workspace', 'supervisor'].includes(area.id))!;
    await expect(
      rail(page).getByRole('link', { name: th(`common:${first.labelKey}`), exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('banner').getByText(th('common:shell.managementCenter'), { exact: true }),
    ).toHaveCount(0);
  });

  test('U7.2 the keyboard opens any menu; Back and Forward walk the pages opened in this document', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockNavigation(page, { status: 200, body: center() });
    await page.goto('/?view=voice-routing&section=queues&tenant=demo');
    const back = page.getByRole('button', { name: th('ui:shell.back'), exact: true });
    const forward = page.getByRole('button', { name: th('ui:shell.forward'), exact: true });
    await expect(back).toHaveAttribute('aria-disabled', 'true');
    await page.evaluate(() => Object.assign(window, { sameDocument: true }));

    await page.keyboard.press('ControlOrMeta+k');
    const search = page.getByRole('combobox', { name: th('ui:menuSearch.title') });
    await expect(search).toBeFocused();
    await search.fill('zzzz');
    await expect(page.getByText(th('ui:menuSearch.noMatch'))).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(search).toHaveCount(0);

    // a sub-page of the open app switches in place
    await page.keyboard.press('ControlOrMeta+k');
    await search.fill(
      `${th('common:navigation.pages.voiceRouting.skills')} ${th('common:navigation.areas.routing')}`,
    );
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/section=skills/);
    await expect(search).toHaveCount(0);
    await back.click();
    await expect(page).toHaveURL(/section=queues/);
    await expect(back).toHaveAttribute('aria-disabled', 'true');
    await forward.click();
    await expect(page).toHaveURL(/section=skills/);
    await expect(forward).toHaveAttribute('aria-disabled', 'true');
    expect(await page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument)).toBe(
      true,
    );

    // another page: this harness has no Console router, so it loads — Back would leave the document, so it is off
    await page.keyboard.press('ControlOrMeta+k');
    await search.fill(th('common:navigation.apps.customerTags'));
    await expect(page.getByRole('option')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/view=customer-tags/);
    await expect(back).toHaveAttribute('aria-disabled', 'true');
  });

  test('U7.2 the open search passes axe, and lists the Workspace pages in their window', async ({
    page,
  }) => {
    await mockNavigation(page, { status: 200, body: center() });
    await page.goto('/?view=journeys&tenant=demo');
    await page.getByRole('button', { name: th('ui:menuSearch.open') }).click();
    await page.getByRole('combobox').fill(th('common:navigation.apps.supervisorWorkspace'));
    await expect(page.getByRole('option').first()).toHaveAttribute(
      'target',
      /^dcontact-workspace\|/,
    );
    // a shift page opens in the Workspace, so the center does not offer its own copy
    await page.getByRole('combobox').fill(th('common:navigation.apps.agentHistory'));
    await expect(page.getByRole('option')).toHaveCount(0);
    await page.getByRole('combobox').fill('');
    const result = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(result.violations).toEqual([]);
  });
});
