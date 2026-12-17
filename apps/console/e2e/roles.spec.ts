/** #1323 (AM5a): People › Roles and permissions — the API is mocked; the rules behind the table are tested in the API */
import AxeBuilder from '@axe-core/playwright';
import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { homeNavigation } from './support/home-navigation';

const catalogs = {
  'en-GB': createRequire(import.meta.url)('../src/i18n/locales/en/roles.json'),
  'th-TH': createRequire(import.meta.url)('../src/i18n/locales/th/roles.json'),
} as const;

const tenant = { level: 'manage', scope: 'tenant' };
const view = {
  roles: [
    { id: 'agent', kind: 'base', members: 12 },
    { id: 'supervisor', kind: 'base', members: 1 },
    { id: 'admin', kind: 'base', members: 2 },
    { id: 'employee', kind: 'base', members: 0 },
    { id: 'wfm_planner', kind: 'addOn', members: null },
    { id: 'compliance', kind: 'addOn', members: null },
    { id: 'phone.use', kind: 'addOn', members: null },
  ],
  capabilities: [
    { id: 'agentWork', group: 'work', roles: { agent: { level: 'use', scope: 'own' } } },
    {
      id: 'live',
      group: 'team',
      roles: { supervisor: { level: 'manage', scope: 'team' }, admin: tenant },
    },
    {
      id: 'dispositions',
      group: 'routing',
      roles: { supervisor: { level: 'view', scope: 'tenant' }, admin: tenant },
    },
    // a newer API may know a task this page does not
    { id: 'brandNew', group: 'routing', roles: { admin: tenant } },
  ],
};

async function open(page: Page, answer: () => { status?: number; json: unknown }) {
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ json: homeNavigation(['admin'], true, null, true) }),
  );
  await page.route('**/api/v1/tenant/roles', (route) => route.fulfill(answer()));
  await page.goto('/?view=roles&tenant=demo');
}

for (const locale of ['en-GB', 'th-TH'] as const)
  test.describe(locale, () => {
    test.use({ locale, viewport: { width: locale === 'en-GB' ? 1440 : 390, height: 860 } });
    const text = catalogs[locale];

    test('shows what each role can do, whose data and how many accounts', async ({ page }) => {
      await open(page, () => ({ json: view }));
      await expect(page.getByRole('heading', { level: 1, name: text.title })).toBeVisible();

      const row = page.getByRole('row').filter({ hasText: text.capabilities.dispositions });
      const cells = row.getByRole('cell');
      await expect(cells).toHaveCount(7);
      await expect(cells.nth(0)).toContainText(text.noAccess);
      await expect(cells.nth(1)).toContainText(text.levels.view);
      await expect(cells.nth(2)).toContainText(text.levels.manage);
      await expect(
        page.getByRole('row').filter({ hasText: text.capabilities.live }).getByRole('cell').nth(1),
      ).toContainText(text.scopes.team);

      const header = page.getByRole('columnheader');
      await expect(header.nth(1)).toContainText(text.members_other.replace('{{count}}', '12'));
      await expect(header.nth(5)).toContainText(text.addOn);
      await expect(page.getByRole('row').filter({ hasText: 'brandNew' })).toHaveCount(1);

      // the table scrolls, the page does not
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      ).toBe(0);
      const { violations } = await new AxeBuilder({ page }).include('.rp-root').analyze();
      expect(
        violations
          .filter(({ impact }) => impact === 'serious' || impact === 'critical')
          .map(({ id, nodes }) => `${id}: ${nodes[0]?.target}`),
      ).toEqual([]);
    });

    test('says what went wrong and can be tried again', async ({ page }) => {
      let status = 500;
      await open(page, () => (status === 200 ? { json: view } : { status, json: {} }));
      await expect(page.getByRole('alert')).toContainText(text.errors.UNKNOWN);
      status = 200;
      await page.getByRole('button', { name: text.retry }).click();
      await expect(page.getByRole('table')).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
      status = 403;
      await page.reload();
      await expect(page.getByRole('alert')).toContainText(text.errors.FORBIDDEN);
      await expect(page.getByRole('button', { name: text.retry })).toHaveCount(0);
    });
  });
