/** #1327 (AM8): Routing › Blocked callers — the API is mocked; matching and permissions are tested in the API */
import AxeBuilder from '@axe-core/playwright';
import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { homeNavigation } from './support/home-navigation';

const catalogs = {
  'en-GB': createRequire(import.meta.url)('../src/i18n/locales/en/inbound-blocks.json'),
  'th-TH': createRequire(import.meta.url)('../src/i18n/locales/th/inbound-blocks.json'),
} as const;

interface Rule {
  id: string;
  kind: string;
  value: string;
  effect: string;
  reason: string;
  expiresAt: string | null;
  createdAt: string;
  createdBy: string | null;
  hitCount: number;
  lastHitAt: string | null;
}
const rule = (value: string, change: Partial<Rule> = {}): Rule => ({
  id: `rule-${value}`,
  kind: 'NUMBER',
  value,
  effect: 'BLOCK',
  reason: 'Prank calls',
  expiresAt: null,
  createdAt: '2026-12-17T03:00:00.000Z',
  createdBy: 'Admin One',
  hitCount: 0,
  lastHitAt: null,
  ...change,
});

async function open(page: Page, canEdit: boolean, rules: Rule[] = []) {
  const server = { rules, posts: [] as Record<string, unknown>[], refuse: undefined as unknown };
  const list = () => ({ canEdit, limit: 1000, rules: server.rules });
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ json: homeNavigation([canEdit ? 'admin' : 'supervisor'], true, null, true) }),
  );
  await page.route('**/api/v1/inbound-blocks**', async (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      server.posts.push(body);
      if (server.refuse) return route.fulfill({ status: 400, json: server.refuse });
      const value =
        body.kind === 'PREFIX'
          ? `+66${String(body.value).slice(1)}`
          : `+66${String(body.value).replace(/\D/g, '').slice(1)}`;
      server.rules = [
        rule(value, {
          kind: String(body.kind),
          effect: String(body.effect),
          reason: String(body.reason),
          expiresAt: (body.expiresAt as string | null) ?? null,
          createdAt: new Date().toISOString(),
        }),
        ...server.rules,
      ];
      return route.fulfill({ json: list() });
    }
    if (request.method() === 'DELETE') {
      const id = decodeURIComponent(new URL(request.url()).pathname.split('/').pop()!);
      server.rules = server.rules.filter((item) => item.id !== id);
    }
    return route.fulfill({ json: list() });
  });
  await page.goto('/?view=inbound-blocks&tenant=demo');
  return server;
}

async function evidence(page: Page, name: string) {
  const dir = process.env.INBOUND_BLOCKS_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test.describe('en-GB Admin', () => {
  test.use({ locale: 'en-GB', viewport: { width: 1440, height: 900 } });
  const text = catalogs['en-GB'];

  test('adds a block and an exception, is told what is wrong at the field, and removes a rule', async ({
    page,
  }) => {
    const server = await open(page, true, [
      rule('+6690', {
        kind: 'PREFIX',
        reason: 'Robocall range',
        hitCount: 12,
        lastHitAt: '2026-12-18T01:00:00.000Z',
      }),
    ]);
    await expect(page.getByRole('heading', { level: 1, name: text.title })).toBeVisible();
    const form = page.getByRole('region', { name: text.add.title });
    const table = page.getByRole('grid', { name: text.list.title });
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table).toContainText('12 calls refused');

    // nothing typed: the number says so and takes the focus
    await form.getByRole('button', { name: text.add.submit }).click();
    const number = form.getByRole('textbox', { name: text.fields.value });
    await expect(number).toBeFocused();
    await expect(form).toContainText(text.fieldErrors.value.REQUIRED);

    await number.fill('081-234-5678');
    await form.getByRole('textbox', { name: text.fields.reason }).fill('Threatening calls');
    await form.getByRole('button', { name: text.fields.expiry }).click();
    await page.getByRole('option', { name: '7 days' }).click();
    await form.getByRole('button', { name: text.add.submit }).click();
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table.getByRole('row').nth(1)).toContainText('+66812345678');
    expect(server.posts[0]).toMatchObject({
      kind: 'NUMBER',
      value: '081-234-5678',
      effect: 'BLOCK',
      reason: 'Threatening calls',
    });
    expect(Date.parse(String(server.posts[0]!.expiresAt)) - Date.now()).toBeGreaterThan(
      6 * 86_400_000,
    );
    // ready for the next number
    await expect(number).toHaveValue('');
    await expect(number).toBeFocused();

    // a prefix the API finds too broad is told at the field
    server.refuse = { error: { code: 'TOO_BROAD', field: 'value' } };
    await form.getByRole('button', { name: text.fields.kind }).click();
    await page.getByRole('option', { name: text.kind.PREFIX }).click();
    const prefix = form.getByRole('textbox', { name: text.fields.prefix });
    await prefix.fill('0');
    await form.getByRole('textbox', { name: text.fields.reason }).fill('Everything');
    await form.getByRole('button', { name: text.add.submit }).click();
    await expect(prefix).toBeFocused();
    await expect(form).toContainText(text.errors.TOO_BROAD);

    // an exception inside the blocked range
    server.refuse = undefined;
    await form.getByRole('button', { name: text.fields.effect }).click();
    await page.getByRole('option', { name: text.effect.ALLOW }).click();
    await form.getByRole('button', { name: text.fields.kind }).click();
    await page.getByRole('option', { name: text.kind.NUMBER }).click();
    await form.getByRole('textbox', { name: text.fields.value }).fill('0900000001');
    await form.getByRole('textbox', { name: text.fields.reason }).fill('Our courier');
    await form.getByRole('button', { name: text.add.submitAllow }).click();
    await expect(table.getByRole('row').nth(1)).toContainText(text.effect.ALLOW);
    await expect(table.getByRole('row').nth(1)).toContainText(text.list.notCounted);
    await evidence(page, 'inbound-blocks-admin-en');
    expect(
      (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()).violations,
    ).toEqual([]);

    // removing asks first, then the keyboard goes on from the search
    await table.getByRole('button', { name: 'Remove the rule for +66812345678' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Remove the rule for +66812345678' });
    await expect(dialog).toContainText(text.remove.detailBlock);
    await dialog.getByRole('button', { name: text.remove.confirm }).click();
    await expect(dialog).toHaveCount(0);
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(page.getByRole('searchbox', { name: text.list.search })).toBeFocused();
    await expect(table).not.toContainText('+66812345678');
  });
});

test.describe('th-TH Supervisor', () => {
  test.use({ locale: 'th-TH', viewport: { width: 390, height: 860 } });
  const text = catalogs['th-TH'];

  test('reads the list and searches it, with no way to change it', async ({ page }) => {
    await open(page, false, [
      rule('+66812345678'),
      rule('+6690', { kind: 'PREFIX', reason: 'Robocall range' }),
      rule('+66822222222', { expiresAt: '2026-12-01T00:00:00.000Z' }),
    ]);
    await expect(page.getByRole('heading', { level: 1, name: text.title })).toBeVisible();
    await expect(page.getByText(text.readOnly)).toBeVisible();
    await expect(page.getByRole('region', { name: text.add.title })).toHaveCount(0);
    const table = page.getByRole('grid', { name: text.list.title });
    await expect(table.getByRole('button')).toHaveCount(0);
    await expect(table).toContainText(text.list.ended);
    // nothing to act on, so no column for it
    await expect(table.getByRole('columnheader')).toHaveCount(6);
    await page.getByRole('searchbox', { name: text.list.search }).fill('090');
    await expect(table.getByRole('row')).toHaveCount(2);
    await page.getByRole('searchbox', { name: text.list.search }).fill('ไม่มี'); // allow-thai: a search that finds nothing
    await expect(page.getByText(text.list.noMatch)).toBeVisible();
    await evidence(page, 'inbound-blocks-supervisor-th');
    expect(
      (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()).violations,
    ).toEqual([]);
  });
});
