/** #1340 (B1): Integrations › CRM page for calls — the API is mocked; the rules are tested in the API */
import AxeBuilder from '@axe-core/playwright';
import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { homeNavigation } from './support/home-navigation';

const catalogs = {
  'en-GB': createRequire(import.meta.url)('../src/i18n/locales/en/crm-url.json'),
  'th-TH': createRequire(import.meta.url)('../src/i18n/locales/th/crm-url.json'),
} as const;

async function open(page: Page, template = '') {
  const server = {
    revision: template ? 1 : 0,
    template,
    openOn: 'ANSWERED',
    puts: [] as Record<string, unknown>[],
    refuse: undefined as unknown,
  };
  const view = () => ({
    settings: {
      revision: server.revision,
      urlTemplate: server.template,
      openOn: server.openOn,
    },
    origin: server.template ? new URL(server.template.replace(/\{[^}]*\}/g, 'x')).origin : null,
    lastSaved: server.revision ? { at: '2026-12-18T03:00:00.000Z', byName: 'Admin One' } : null,
  });
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ json: homeNavigation(['admin'], true, null, true) }),
  );
  await page.route('**/api/v1/tenant/crm-url', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const body = request.postDataJSON() as Record<string, unknown>;
      server.puts.push(body);
      if (server.refuse) return route.fulfill({ status: 409, json: server.refuse });
      server.template = String(body.urlTemplate);
      server.openOn = String(body.openOn);
      server.revision += 1;
    }
    return route.fulfill({ json: view() });
  });
  await page.goto('/?view=crm-url&tenant=demo');
  return server;
}

for (const [locale, viewport] of [
  ['en-GB', { width: 1440, height: 900 }],
  ['th-TH', { width: 390, height: 844 }],
] as const) {
  test.describe(`${locale} Admin`, () => {
    test.use({ locale, viewport });
    const text = catalogs[locale];

    test('sets a template, sees the preview, is told what is wrong and turns it off', async ({
      page,
    }) => {
      const server = await open(page);
      await expect(page.getByRole('heading', { level: 1, name: text.title })).toBeVisible();
      const template = page.getByRole('textbox', { name: text.fields.template });
      await expect(page.getByRole('button', { name: text.save })).toBeDisabled();
      await expect(page.getByText(text.preview.off)).toBeVisible();

      // a wrong address is told at the field and cannot be saved
      await template.fill('http://crm.example.com/{phone}');
      await expect(page.getByText(text.invalid.NOT_HTTPS)).toBeVisible();
      await expect(page.getByRole('button', { name: text.save })).toBeDisabled();

      await template.fill('https://crm.example.com/c?p={phone}&q={queue}');
      await expect(page.getByTestId('crm-preview-url')).toHaveText(
        'https://crm.example.com/c?p=%2B66812345678&q=Sales',
      );
      await page.getByRole('button', { name: text.fields.openOn }).click();
      await page.getByRole('option', { name: text.openOn.RINGING }).click();
      await page.getByRole('button', { name: text.save }).click();
      await expect(
        page.getByText(
          text.lastSavedBy.replace('{{name}}', 'Admin One').split('{{time}}')[0]!.trim(),
          { exact: false },
        ),
      ).toBeVisible();
      expect(server.puts[0]).toMatchObject({
        expectedRevision: 0,
        urlTemplate: 'https://crm.example.com/c?p={phone}&q={queue}',
        openOn: 'RINGING',
      });

      // another Admin saved first
      server.refuse = { error: { code: 'REVISION_CONFLICT' } };
      await template.fill('https://crm.example.com/other');
      await page.getByRole('button', { name: text.save }).click();
      await expect(page.locator('.crm-problem')).toContainText(text.errors.REVISION_CONFLICT);
      server.refuse = undefined;
      await page.getByRole('button', { name: text.loadLatest }).click();
      await expect(template).toHaveValue('https://crm.example.com/c?p={phone}&q={queue}');

      // empty = off
      await template.fill('');
      await page.getByRole('button', { name: text.save }).click();
      expect(server.puts.at(-1)).toMatchObject({ urlTemplate: '' });
      await expect(page.getByText(text.preview.off)).toBeVisible();

      expect(
        (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()).violations,
      ).toEqual([]);
    });
  });
}
