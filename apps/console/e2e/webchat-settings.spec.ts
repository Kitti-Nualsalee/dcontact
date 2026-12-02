import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { th } from './support/catalog';
import {
  NEW_ID,
  WIDGET_ID,
  mockChannels,
  tenantId,
  widget,
  type MockState,
} from './support/channels-mock';

const T = (key: string, options?: Record<string, unknown>) => th(`webchat:${key}`, options);
const C = (key: string, options?: Record<string, unknown>) =>
  th(`customerChannels:${key}`, options);

/**
 * #1044, #1095: one Web Chat widget page — the API is mocked with page.route
 * (real permissions and revisions are checked by the API integration)
 */
test.use({ locale: 'th-TH' });

const EDIT = `/?view=customer-channels&type=webchat&id=${WIDGET_ID}&tenant=demo`;
const NEW = '/?view=customer-channels&type=webchat&new=1&tenant=demo';

const open = async (page: Page, change: Partial<MockState> = {}, row = widget()) => {
  const state: MockState = {
    widgets: [row],
    channels: null,
    chat: { revision: 1, maxChatsPerAgent: 3 },
    ...change,
  };
  const writes = await mockChannels(page, state);
  return { state, writes };
};

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    result.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
}

test('first time: defaults, checklist, and a first save creates the embed code', async ({
  page,
}) => {
  const { writes } = await open(page, { widgets: [] });
  await page.goto(NEW);
  await expect(
    page.getByRole('heading', { name: C('detail.newTitle', { type: 'Web Chat' }), level: 1 }),
  ).toBeVisible();
  await expect(page.getByText(T('firstTime', { minutes: 10 }))).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: T('routing.idle') })).toHaveValue('10');
  await expect(page.getByText(T('snippet.afterSave'))).toBeVisible();
  await expect(page.getByRole('button', { name: T('snippet.copy') })).toBeDisabled();
  await axe(page);

  await page.getByRole('textbox', { name: C('identity.name') }).fill('Shop');
  await page.getByRole('button', { name: new RegExp(T('routing.queuePlaceholder')) }).click();
  await page.getByRole('option', { name: /Online Sales/ }).click();
  await page
    .getByRole('textbox', { name: T('origins.newLabel') })
    .fill('HTTPS://Shop.Example.com/');
  await page.getByRole('button', { name: T('origins.add') }).click();
  await expect(page.getByText('https://shop.example.com', { exact: true })).toBeVisible();
  await page.getByText(T('state.toggle'), { exact: true }).click();
  await page.getByRole('button', { name: C('detail.create') }).click();

  await expect(page.getByText(C('detail.created', { name: 'Shop' }))).toBeVisible();
  expect(writes[0]!.body).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    displayName: 'Shop',
    enabled: true,
    queueId: 'q-sales',
    allowedOrigins: ['https://shop.example.com'],
    greetingTh: '',
    greetingEn: '',
    idleTimeoutSec: 600,
  });
  const snippet = page.getByLabel(T('snippet.label'));
  await expect(snippet).toContainText('/api/v1/webchat/widget.js');
  await expect(snippet).toContainText(`data-tenant="${tenantId}"`);
  await expect(snippet).toContainText(`data-widget="${NEW_ID}"`);
  await expect(page.getByText(T('status.enabled'), { exact: true })).toBeVisible();
  const preview = page.getByRole('link', { name: T('preview.open') });
  await expect(preview).toHaveAttribute(
    'href',
    new RegExp(`/api/v1/webchat/demo\\?tenant=.*&widget=${NEW_ID}`),
  );
  await expect(preview).toHaveAttribute('target', '_blank');
});

test('loading shows a skeleton with a status message and no form yet', async ({ page }) => {
  await open(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/v1/webchat/widgets/${WIDGET_ID}`, async (route) => {
    await gate;
    return route.fallback();
  });
  await page.goto(EDIT);
  await expect(page.getByRole('status')).toContainText(T('loading'));
  await expect(page.getByRole('switch')).toHaveCount(0);
  release();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Shop site');
});

test('the cap is no longer on the form: a hint points to the list instead', async ({ page }) => {
  await open(page);
  await page.goto(EDIT);
  await expect(page.getByRole('spinbutton', { name: C('capacity.label') })).toHaveCount(0);
  await expect(page.getByText(T('routing.capacityMoved'))).toBeVisible();
  // the link has its own wording, so it does not read like the Back button
  await page.getByRole('button', { name: T('routing.capacityLink') }).click();
  await expect(page.getByRole('heading', { level: 1, name: C('title') })).toBeVisible();
});

test('cannot turn on without a domain: errors under the field, a checklist, and nothing is sent', async ({
  page,
}) => {
  const { writes } = await open(page, {}, widget({ enabled: false, allowedOrigins: [] }));
  await page.goto(EDIT);
  await expect(page.getByText(T('status.disabled'), { exact: true })).toBeVisible();
  await page.getByText(T('state.toggle'), { exact: true }).click();
  await page.getByRole('button', { name: T('save'), exact: true }).click();
  await expect(page.getByText(T('errors.originRequired'))).toBeVisible();
  await expect(page.getByText(T('state.cannotEnable', { count: 1 }))).toBeVisible();
  // focus goes to the first field that is wrong
  await expect(page.getByRole('textbox', { name: T('origins.newLabel') })).toBeFocused();
  expect(writes).toHaveLength(0);
  await axe(page);
});

test('wrong values are reported under their own field before anything is sent', async ({
  page,
}) => {
  const { writes } = await open(page);
  await page.goto(EDIT);
  await page.getByRole('spinbutton', { name: T('routing.idle') }).fill('90');
  await page.getByRole('textbox', { name: C('identity.name') }).fill('');
  await page
    .getByRole('textbox', { name: T('origins.newLabel') })
    .fill('https://shop.example.com/checkout');
  await page.getByRole('button', { name: T('origins.add') }).click();
  await expect(page.getByText(T('origins.invalid'))).toBeVisible();
  await page.getByRole('button', { name: T('save'), exact: true }).click();
  await expect(page.getByText(T('errors.idleRange'))).toBeVisible();
  await expect(page.getByText(C('identity.nameRequired'))).toBeVisible();
  // the name comes first on the page, so it takes focus
  await expect(page.getByRole('textbox', { name: C('identity.name') })).toBeFocused();
  expect(writes).toHaveLength(0);
});

test('a failed save keeps what was typed and can be tried again', async ({ page }) => {
  const { writes } = await open(page, { failWrite: { status: 503 } });
  await page.goto(EDIT);
  await page.getByRole('textbox', { name: T('welcome.en') }).fill('Hello from the shop');
  await page.getByRole('button', { name: T('save'), exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(T('saveFailed'));
  await expect(page.getByRole('textbox', { name: T('welcome.en') })).toHaveValue(
    'Hello from the shop',
  );
  await page.getByRole('button', { name: T('retrySave') }).click();
  expect(writes).toHaveLength(2);
});

test('a revision conflict says so, keeps the typed text, and lets the person take the latest', async ({
  page,
}) => {
  await open(page, { failWrite: { status: 409, body: { code: 'REVISION_CONFLICT' } } });
  await page.goto(EDIT);
  await page.getByRole('textbox', { name: T('welcome.en') }).fill('My edit');
  await page.getByRole('button', { name: T('save'), exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(T('conflict'));
  await expect(page.getByRole('textbox', { name: T('welcome.en') })).toHaveValue('My edit');
  await page.getByRole('button', { name: T('conflictUseLatest') }).click();
  await expect(page.getByRole('textbox', { name: T('welcome.en') })).toHaveValue('Hello');
});

test('Supervisor sees the settings read-only with the reason, and can still copy the embed code', async ({
  page,
}) => {
  await open(page, { canEdit: false });
  await page.goto(EDIT);
  await expect(page.getByText(T('readOnly'))).toBeVisible();
  await expect(page.getByRole('switch', { name: T('state.toggle') })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: C('identity.name') })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: T('welcome.th') })).toBeDisabled();
  await expect(page.getByRole('button', { name: T('save'), exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: T('origins.add') })).toHaveCount(0);
  await expect(page.getByRole('button', { name: T('snippet.copy') })).toBeEnabled();
  await axe(page);
});

test('copying the embed code switches the button to "copied"', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page);
  await page.goto(EDIT);
  await page.getByRole('button', { name: T('snippet.copy') }).click();
  await expect(page.getByRole('button', { name: T('snippet.copied') })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    `data-widget="${WIDGET_ID}"`,
  );
});

test('403 on a widget shows the no-access page', async ({ page }) => {
  await open(page);
  await page.route(`**/api/v1/webchat/widgets/${WIDGET_ID}`, (route) =>
    route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } }),
  );
  await page.goto(EDIT);
  await expect(page.getByRole('heading', { name: T('forbidden.title') })).toBeVisible();
  await axe(page);
});

test('long origins and a full list keep the page usable', async ({ page }) => {
  const origins = Array.from(
    { length: 10 },
    (_, index) => `https://very-long-subdomain-name-${index}.shop-with-a-long-name.example.co.th`,
  );
  await open(page, {}, widget({ allowedOrigins: origins }));
  await page.goto(EDIT);
  await expect(page.getByText(T('origins.limit', { limit: 10 }))).toBeVisible();
  await expect(page.getByRole('textbox', { name: T('origins.newLabel') })).toHaveCount(0);
  await page.getByRole('button', { name: T('origins.remove', { origin: origins[0] }) }).click();
  await expect(page.getByRole('textbox', { name: T('origins.newLabel') })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
