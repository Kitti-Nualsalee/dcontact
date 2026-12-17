/**
 * #1321 Configuration history in the Console with a simulated API. Who may read it, tenant isolation and what each
 * module's audit shows are covered by the API integration tests.
 */
import { readFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { HistoryItem } from '../src/config-history/api';
import { en, th } from './support/catalog';
import { homeNavigation } from './support/home-navigation';

test.use({ viewport: { width: 1440, height: 900 } });

const ADMIN = { id: '00000000-0000-4000-8000-0000000000a1', name: 'Ada Admin' };
const QUEUE = { type: 'queue', id: '00000000-0000-4000-8000-0000000000b1', name: 'Billing' };

const rows: HistoryItem[] = [
  {
    id: 'line:1',
    at: '2026-12-18T03:00:00.000000Z',
    module: 'channels',
    action: 'updated',
    actor: ADMIN,
    object: { type: 'lineChannel', id: '00000000-0000-4000-8000-0000000000c1', name: 'Shop' },
    changes: [
      { field: 'accessToken' },
      { field: 'displayName', before: 'Old shop', after: 'Shop' },
    ],
    reason: null,
  },
  {
    id: 'people:1',
    at: '2026-12-18T02:00:00.000000Z',
    module: 'people',
    action: 'invited',
    actor: ADMIN,
    object: { type: 'user', id: '00000000-0000-4000-8000-0000000000d1', name: 'Gail Agent' },
    changes: [],
    reason: null,
  },
  {
    id: 'queue:2',
    at: '2026-12-18T01:00:00.000000Z',
    module: 'routing',
    action: 'updated',
    actor: { id: null, name: null },
    object: QUEUE,
    changes: [
      { field: 'name', before: 'Bills', after: '=Billing' },
      { field: 'priority', before: 1, after: 5 },
      { field: 'maxWaitSec', before: 60, after: 90 },
      { field: 'offerTimeoutSec', before: 20, after: 25 },
      { field: 'isActive', before: false, after: true },
      { field: 'recordingEnabled', before: null, after: true },
    ],
    reason: 'Busy season',
  },
  {
    id: 'queue:1',
    at: '2026-12-17T01:00:00.000000Z',
    module: 'routing',
    action: 'created',
    actor: ADMIN,
    object: QUEUE,
    changes: [],
    reason: null,
  },
];

async function open(page: Page, options: { status?: () => number; items?: HistoryItem[] } = {}) {
  const items = options.items ?? rows;
  const asked: URLSearchParams[] = [];
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ json: homeNavigation(['admin']) }),
  );
  await page.route('**/api/v1/config-history**', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    asked.push(query);
    const status = options.status?.() ?? 200;
    if (status !== 200) return route.fulfill({ status, json: { code: 'X' } });
    const found = items.filter(
      (item) =>
        (!query.get('module') || item.module === query.get('module')) &&
        (!query.get('actorId') || item.actor.id === query.get('actorId')) &&
        (!query.get('objectId') || item.object.id === query.get('objectId')),
    );
    const start = Number(query.get('cursor') ?? 0);
    // three on a page, so the sample has a second one
    return route.fulfill({
      json: {
        items: found.slice(start, start + 3),
        nextCursor: found.length > start + 3 ? String(start + 3) : null,
        ...(start ? {} : { actors: [ADMIN] }),
      },
    });
  });
  await page.goto('/?view=config-history&tenant=demo');
  return asked;
}

const t = (key: string, values: Record<string, string | number> = {}) =>
  Object.entries(values).reduce(
    (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
    en(`configHistory:${key}`),
  );

async function pick(page: Page, label: string, option: string) {
  await page.getByRole('button', { name: new RegExp(`${label}$`) }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test.describe('English', () => {
  test.use({ locale: 'en-GB', timezoneId: 'Asia/Bangkok' });

  test('lists changes of every module, names a secret without a value and loads older ones', async ({
    page,
  }) => {
    await open(page);
    const row = (name: string) => page.getByRole('row').filter({ hasText: name });
    await expect(row('Shop')).toContainText('Access token (changed)');
    await expect(row('Shop')).toContainText('Display name: Old shop → Shop');
    await expect(row('Gail Agent')).toContainText(t('actions.invited'));
    // a long list is folded until asked for
    const queue = row('Reason: Busy season');
    await expect(queue).not.toContainText('Call recording');
    await queue.getByRole('button', { name: t('change.more', { count: 2 }) }).click();
    await expect(queue).toContainText('Call recording: On');
    await expect(queue).toContainText('Active: Off → On');
    await expect(queue).toContainText(t('unknownActor'));

    await page.getByRole('button', { name: t('more') }).click();
    await expect(page.getByRole('row')).toHaveCount(5);
    // the pressed button is gone after the last page
    await expect(page.getByText(t('end'))).toBeFocused();
    await expect(
      page.getByRole('status').getByText(t('shownAll_other', { count: 4 })),
    ).toBeVisible();

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
      .analyze();
    expect(
      results.violations
        .filter(({ impact }) => impact === 'serious' || impact === 'critical')
        .map(({ id, nodes }) => `${id}: ${nodes[0]?.target}`),
    ).toEqual([]);
  });

  test('filters by area, person, day and one item', async ({ page }) => {
    const asked = await open(page);
    await expect(page.getByRole('row')).toHaveCount(4);
    await pick(page, t('filters.module'), t('modules.people'));
    await expect(page.getByRole('row')).toHaveCount(2);
    await pick(page, t('filters.module'), t('filters.allModules'));
    await pick(page, t('filters.actor'), ADMIN.name);
    await expect(page.getByText(t('unknownActor'))).toHaveCount(0);

    await page.getByLabel(t('filters.from')).fill('2026-12-18');
    await page.getByLabel(t('filters.to'), { exact: true }).fill('2026-12-18');
    await expect
      .poll(() => [asked.at(-1)!.get('from'), asked.at(-1)!.get('to')])
      .toEqual(['2026-12-17T17:00:00.000Z', '2026-12-18T17:00:00.000Z']);
    const count = asked.length;
    await page.getByLabel(t('filters.to'), { exact: true }).fill('2026-12-01');
    await expect(page.getByText(t('filters.invalidDates'))).toBeVisible();
    expect(asked.length).toBe(count);
    await page.getByLabel(t('filters.to'), { exact: true }).fill('');

    await page
      .getByRole('button', { name: t('filters.onlyThisOf', { name: 'Billing' }) })
      .first()
      .click();
    await expect(page.getByText('Showing only Queue: Billing')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    expect(asked.at(-1)!.get('objectId')).toBe(QUEUE.id);
    await page.getByRole('button', { name: t('filters.clearObject') }).click();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  });

  test('the file holds every page of the filter and nothing else', async ({ page }) => {
    const asked = await open(page);
    await pick(page, t('filters.actor'), ADMIN.name);
    await expect(page.getByText(t('unknownActor'))).toHaveCount(0);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: t('export.action') }).click();
    const text = await readFile(await (await download).path(), 'utf8');
    const lines = text.trim().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('"Time","Area","Action"');
    expect(lines[1]).toContain('"Chat channels","Updated","LINE","Shop","Ada Admin"');
    expect(text).not.toContain('Busy season');
    expect(asked.at(-1)!.get('actorId')).toBe(ADMIN.id);
    await expect(page.getByText(t('export.done_other', { count: 3 }))).toBeVisible();
  });

  test('says what went wrong, and an empty filter can be cleared', async ({ page }) => {
    let status = 500;
    await open(page, { status: () => status });
    await expect(page.getByRole('alert')).toContainText(t('errors.UNKNOWN'));
    status = 200;
    await page.getByRole('button', { name: t('retry') }).click();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(page.getByRole('row')).toHaveCount(4);
    // older changes that fail keep the rows, say so next to the button and can be asked for again
    status = 500;
    await page.getByRole('button', { name: t('more') }).click();
    await expect(page.getByRole('alert')).toContainText(t('moreFailed'));
    await expect(page.getByRole('button', { name: t('more') })).toBeFocused();
    await page.getByRole('button', { name: t('export.action') }).click();
    await expect(page.getByRole('alert')).toContainText(t('export.failed'));
    await expect(page.getByRole('row')).toHaveCount(4);
    status = 200;
    await page.getByRole('button', { name: t('more') }).click();
    await expect(page.getByRole('row')).toHaveCount(5);

    await pick(page, t('filters.module'), t('modules.wfm'));
    await expect(page.getByRole('status').getByText(t('emptyFiltered'))).toBeVisible();
    await page.getByRole('button', { name: t('filters.clear') }).click();
    await expect(page.getByRole('row')).toHaveCount(4);
    status = 403;
    await pick(page, t('filters.module'), t('modules.people'));
    await expect(page.getByRole('alert')).toContainText(t('errors.FORBIDDEN'));
    await expect(page.getByRole('button', { name: t('export.action') })).toHaveCount(0);
  });
});

test.describe('Thai', () => {
  test.use({ locale: 'th-TH' });

  test('reads in Thai on a narrow screen without scrolling the page sideways', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    await expect(
      page.getByRole('heading', { level: 1, name: th('configHistory:title') }),
    ).toBeVisible();
    await expect(page.getByRole('row').nth(1)).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
  });
});
