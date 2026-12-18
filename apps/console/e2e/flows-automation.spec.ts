import { expect, test } from '@playwright/test';
import { en } from './support/catalog';

/** #1331 4d: an Admin adds an endpoint, keeps its secret, and connects a bot to it */
test('a new endpoint shows its secret once; a bot added through it is listed with its limit', async ({
  page,
}) => {
  await page.goto('/?view=flows&section=automation&tenant=demo&shell=v3');
  await expect(
    page.getByRole('heading', { name: en('flows:automation.title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('rowheader', { name: 'Practice bot' })).toBeVisible();

  await page.getByRole('button', { name: en('flows:automation.endpoints.add') }).click();
  const add = page.getByRole('dialog', { name: en('flows:automation.endpoints.addTitle') });
  await add.getByRole('textbox', { name: en('flows:automation.col.name') }).fill('CRM');
  const address = add.getByRole('textbox', { name: en('flows:automation.col.address') });
  await address.fill('http://crm.example.com');
  await add.getByRole('button', { name: en('flows:automation.endpoints.create') }).click();
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(address).toBeFocused();
  await address.fill('https://crm.example.com/api');
  await add.getByRole('button', { name: en('flows:automation.endpoints.create') }).click();

  const secret = page.getByRole('dialog', {
    name: en('flows:automation.secret.title', { name: 'CRM' }),
  });
  await expect(secret.getByLabel(en('flows:automation.secret.label'))).toHaveText(/^dcs_/);
  await secret.getByRole('button', { name: en('flows:automation.secret.done') }).click();
  await expect(secret).toHaveCount(0);
  await expect(page.getByRole('rowheader', { name: 'CRM' })).toBeVisible();

  await page.getByRole('button', { name: en('flows:automation.bots.add') }).click();
  const bot = page.getByRole('dialog', { name: en('flows:automation.bots.addTitle') });
  await bot.getByRole('textbox', { name: en('flows:automation.col.name') }).fill('Order bot');
  await bot.getByRole('button', { name: new RegExp(en('flows:automation.col.kind')) }).click();
  await page.getByRole('option', { name: en('flows:automation.kind.EXTERNAL_HTTP') }).click();
  await bot.getByRole('button', { name: new RegExp(en('flows:automation.bots.endpoint')) }).click();
  await page.getByRole('option', { name: 'CRM' }).click();
  await bot.getByRole('textbox', { name: en('flows:automation.bots.limit') }).fill('500');
  await bot.getByRole('button', { name: en('flows:automation.bots.create') }).click();
  await expect(bot).toHaveCount(0);
  const row = page.getByRole('row', { name: /Order bot/ });
  await expect(row).toContainText(en('flows:automation.bots.via', { name: 'CRM' }));
  await expect(row).toContainText(en('flows:automation.sessionsOf', { count: 0, limit: 500 }));
});

test('the Bot and API steps in Add step name their own exits', async ({ page }) => {
  await page.goto('/?view=flows&tenant=demo&shell=v3');
  await page.getByRole('link', { name: 'Main web chat' }).click();
  await page
    .getByRole('button', { name: en('flows:palette.title'), exact: true })
    .first()
    .click();
  const palette = page.getByRole('dialog', { name: en('flows:palette.title') });
  const bot = palette.getByRole('button', { name: new RegExp(`^${en('flows:node.BOT')}`) });
  await expect(bot).toContainText(en('flows:port.bot.handoff'));
  await expect(bot).toContainText(en('flows:port.bot.timeout'));
  const api = palette.getByRole('button', { name: new RegExp(en('flows:node.API')) });
  await expect(api).toContainText(en('flows:port.api.failed'));
  await expect(palette).not.toContainText('port.');
});
