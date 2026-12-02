import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { th } from './support/catalog';
import {
  LINE_ID,
  NEW_ID,
  lineChannel,
  mockChannels,
  tenantId,
  type MockState,
} from './support/channels-mock';

const T = (key: string, options?: Record<string, unknown>) => th(`lineChannel:${key}`, options);
const C = (key: string, options?: Record<string, unknown>) =>
  th(`customerChannels:${key}`, options);

/**
 * #1054, #1095: one LINE Official Account page — the API is mocked with page.route
 * (real permissions, revisions and the LINE token check are covered by the API integration)
 */
test.use({ locale: 'th-TH' });

const SECRET = '0123456789abcdef0123456789abcdef';
const TOKEN = 'tokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd';
const EDIT = `/?view=customer-channels&type=line&id=${LINE_ID}&tenant=demo`;
const NEW = '/?view=customer-channels&type=line&new=1&tenant=demo';

const open = async (page: Page, change: Partial<MockState> = {}, row = lineChannel()) => {
  const state: MockState = {
    widgets: null,
    channels: [row],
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

/** the secret inputs only: a stored value is a group and a button that carry the same name */
const secretInput = (page: Page, name: string) =>
  page.getByLabel(name, { exact: true }).and(page.locator('input'));

const saveButton = (page: Page) => page.getByRole('button', { name: T('save'), exact: true });

test('first time: a first save sends the name, secret and token and then shows the webhook URL', async ({
  page,
}) => {
  const { writes } = await open(page, { channels: [] });
  await page.goto(NEW);
  await expect(
    page.getByRole('heading', { name: C('detail.newTitle', { type: 'LINE' }), level: 1 }),
  ).toBeVisible();
  await expect(page.getByText(T('firstTime', { minutes: 30 }))).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: T('routing.idle') })).toHaveValue('30');
  await expect(page.getByText(T('webhook.afterSave'))).toBeVisible();
  await expect(page.getByRole('button', { name: T('webhook.copy') })).toBeDisabled();
  await axe(page);

  await page.getByRole('textbox', { name: C('identity.name') }).fill('Shop LINE');
  await page.getByRole('button', { name: new RegExp(T('routing.queuePlaceholder')) }).click();
  await page.getByRole('option', { name: /LINE Support/ }).click();
  await page.getByRole('textbox', { name: T('connection.channelId') }).fill('1234567890');
  const secret = secretInput(page, T('connection.secret'));
  await expect(secret).toHaveAttribute('type', 'password');
  await secret.fill(SECRET);
  await secretInput(page, T('connection.token')).fill(TOKEN);
  await page.getByRole('textbox', { name: T('autoReply.label') }).fill('Back soon');
  await page.getByText(T('state.toggle'), { exact: true }).click();
  await page.getByRole('button', { name: C('detail.create') }).click();

  await expect(page.getByText(C('detail.created', { name: 'Shop LINE' }))).toBeVisible();
  expect(writes[0]!.body).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    displayName: 'Shop LINE',
    enabled: true,
    queueId: 'q-line',
    lineChannelId: '1234567890',
    channelSecret: SECRET,
    accessToken: TOKEN,
    autoReplyText: 'Back soon',
    idleTimeoutSec: 1800,
  });
  // the secrets leave the form and come back only as hints
  await expect(page.getByText(T('secret.saved', { hint: '…cdef' }))).toBeVisible();
  await expect(page.getByText(T('secret.saved', { hint: '…' + TOKEN.slice(-4) }))).toBeVisible();
  await expect(secretInput(page, T('connection.secret'))).toHaveCount(0);
  await expect(page.getByText(T('status.enabled'), { exact: true })).toBeVisible();
  const webhook = page.getByLabel(T('webhook.label'));
  await expect(webhook).toContainText(`/api/v1/line/webhook/${tenantId}/${NEW_ID}`);
  const origin = new URL(page.url()).origin;
  await expect(webhook).toContainText(`${origin}/api/v1/line/webhook/`);
});

test('saved secrets are not retyped: the save leaves them out and they stay saved', async ({
  page,
}) => {
  const { writes } = await open(page);
  await page.goto(EDIT);
  await expect(page.getByText(T('secret.saved', { hint: '…cdef' }))).toBeVisible();
  await expect(secretInput(page, T('connection.token'))).toHaveCount(0);
  await expect(saveButton(page)).toBeDisabled();
  await page.getByRole('textbox', { name: T('autoReply.label') }).fill('Updated reply');
  await saveButton(page).click();
  await expect.poll(() => writes.length).toBe(1);
  await expect(saveButton(page)).toBeDisabled();
  expect(writes[0]!.body).toEqual({
    expectedRevision: 4,
    displayName: 'Shop LINE',
    enabled: true,
    queueId: 'q-line',
    lineChannelId: '1234567890',
    autoReplyText: 'Updated reply',
    idleTimeoutSec: 900,
  });
  await expect(page.getByText(T('secret.saved', { hint: '…abcd' }))).toBeVisible();
  await expect(page.getByText(/Somying Admin/)).toBeVisible();
});

test('replacing a token: an input appears, and keeping the saved value goes back to the hint', async ({
  page,
}) => {
  const { writes } = await open(page);
  await page.goto(EDIT);
  await page
    .getByRole('button', { name: T('secret.replaceLabel', { name: T('connection.token') }) })
    .click();
  const token = secretInput(page, T('connection.token'));
  await expect(token).toBeFocused();
  await token.fill(TOKEN);
  await expect(saveButton(page)).toBeEnabled();
  await page.getByRole('button', { name: T('secret.keep') }).click();
  await expect(secretInput(page, T('connection.token'))).toHaveCount(0);
  // the keyboard stays on the field: back on its "Replace" button, not lost to the page
  await expect(
    page.getByRole('button', { name: T('secret.replaceLabel', { name: T('connection.token') }) }),
  ).toBeFocused();
  await expect(saveButton(page)).toBeDisabled();
  expect(writes).toHaveLength(0);
});

test('LINE does not accept the token: the message is under the token field and what was typed stays', async ({
  page,
}) => {
  await open(page, {
    failWrite: { status: 422, body: { code: 'LINE_TOKEN_REJECTED', field: 'accessToken' } },
  });
  await page.goto(EDIT);
  await page
    .getByRole('button', { name: T('secret.replaceLabel', { name: T('connection.token') }) })
    .click();
  await secretInput(page, T('connection.token')).fill(TOKEN);
  await saveButton(page).click();
  await expect(page.getByText(T('errors.tokenRejected'))).toBeVisible();
  await expect(secretInput(page, T('connection.token'))).toHaveValue(TOKEN);
  await expect(secretInput(page, T('connection.token'))).toBeFocused();
  await axe(page);
});

test('cannot turn on without a name, queue, secret and token: errors under the fields and nothing is sent', async ({
  page,
}) => {
  const { writes } = await open(page, { channels: [] });
  await page.goto(NEW);
  await page.getByText(T('state.toggle'), { exact: true }).click();
  await page.getByRole('button', { name: C('detail.create') }).click();
  await expect(page.getByText(C('identity.nameRequired'))).toBeVisible();
  await expect(page.getByText(T('errors.queueRequired'))).toBeVisible();
  await expect(page.getByText(T('errors.secretRequired'))).toBeVisible();
  await expect(page.getByText(T('errors.tokenRequired'))).toBeVisible();
  await expect(page.getByText(T('state.cannotEnable', { count: 3 }))).toBeVisible();
  expect(writes).toHaveLength(0);
  await axe(page);
});

test('wrong values are reported under their own field before anything is sent', async ({
  page,
}) => {
  const { writes } = await open(page, { channels: [] });
  await page.goto(NEW);
  await page.getByRole('textbox', { name: C('identity.name') }).fill('Shop LINE');
  await page.getByRole('textbox', { name: T('connection.channelId') }).fill('12ab');
  await secretInput(page, T('connection.secret')).fill('not-hex');
  await secretInput(page, T('connection.token')).fill('short');
  await page.getByRole('spinbutton', { name: T('routing.idle') }).fill('2000');
  await page.getByRole('button', { name: C('detail.create') }).click();
  await expect(page.getByText(T('errors.channelIdInvalid'))).toBeVisible();
  await expect(page.getByText(T('errors.secretInvalid'))).toBeVisible();
  await expect(page.getByText(T('errors.tokenInvalid'))).toBeVisible();
  await expect(page.getByText(T('errors.idleRange', { min: 1, max: 1440 }))).toBeVisible();
  expect(writes).toHaveLength(0);
});

test('a failed save, LINE being unreachable and a missing secret key each say so and keep the form', async ({
  page,
}) => {
  const { state, writes } = await open(page, { failWrite: { status: 503 } });
  await page.goto(EDIT);
  await page.getByRole('textbox', { name: T('autoReply.label') }).fill('Typed text');
  await saveButton(page).click();
  await expect(page.getByRole('alert')).toContainText(T('saveFailed'));
  await expect(page.getByRole('textbox', { name: T('autoReply.label') })).toHaveValue('Typed text');
  await page.getByRole('button', { name: T('retrySave') }).click();
  expect(writes).toHaveLength(2);

  state.failWrite = { status: 503, body: { code: 'LINE_UNAVAILABLE' } };
  await page.getByRole('button', { name: T('retrySave') }).click();
  await expect(page.getByRole('alert')).toContainText(T('lineUnavailable'));
  await expect(page.getByRole('button', { name: T('retrySave') })).toBeVisible();

  state.failWrite = { status: 503, body: { code: 'SECRET_STORE_UNAVAILABLE' } };
  await page.getByRole('button', { name: T('retrySave') }).click();
  await expect(page.getByRole('alert')).toContainText(T('secretStoreUnavailable'));
  await expect(page.getByRole('button', { name: T('retrySave') })).toHaveCount(0);
});

test('a revision conflict says so, keeps the typed text, and lets the person take the latest', async ({
  page,
}) => {
  await open(page, { failWrite: { status: 409, body: { code: 'REVISION_CONFLICT' } } });
  await page.goto(EDIT);
  await page.getByRole('textbox', { name: T('autoReply.label') }).fill('My edit');
  await saveButton(page).click();
  await expect(page.getByRole('alert')).toContainText(T('conflict'));
  await expect(page.getByRole('textbox', { name: T('autoReply.label') })).toHaveValue('My edit');
  await page.getByRole('button', { name: T('conflictUseLatest') }).click();
  await expect(page.getByRole('textbox', { name: T('autoReply.label') })).toHaveValue(
    'We will be right with you',
  );
});

test('Supervisor sees the settings read-only with the webhook URL and the steps', async ({
  page,
}) => {
  await open(page, { canEdit: false });
  await page.goto(EDIT);
  await expect(page.getByText(T('readOnly'))).toBeVisible();
  await expect(page.getByRole('switch', { name: T('state.toggle') })).toBeDisabled();
  await expect(page.getByRole('spinbutton', { name: T('routing.idle') })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: T('autoReply.label') })).toBeDisabled();
  await expect(page.getByRole('button', { name: T('save'), exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: T('secret.replace') })).toHaveCount(0);
  await expect(page.getByText(T('secret.saved', { hint: '…cdef' }))).toBeVisible();
  await expect(page.getByLabel(T('webhook.label'))).toContainText('/api/v1/line/webhook/');
  await expect(page.getByRole('button', { name: T('webhook.copy') })).toBeEnabled();
  await expect(page.getByText(T('steps.autoResponse'))).toBeVisible();
  await expect(page.getByText(T('quota'))).toBeVisible();
  await axe(page);
});

test('copying the webhook URL switches the button to "copied"', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page);
  await page.goto(EDIT);
  await page.getByRole('button', { name: T('webhook.copy') }).click();
  await expect(page.getByRole('button', { name: T('webhook.copied') })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `${new URL(page.url()).origin}/api/v1/line/webhook/${tenantId}/${LINE_ID}`,
  );
});

test('403 on a channel shows the no-access page', async ({ page }) => {
  await open(page);
  await page.route(`**/api/v1/line/channels/${LINE_ID}`, (route) =>
    route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } }),
  );
  await page.goto(EDIT);
  await expect(page.getByRole('heading', { name: T('forbidden.title') })).toBeVisible();
  await axe(page);
});

test('loading shows a skeleton with a status message and no form yet', async ({ page }) => {
  await open(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/v1/line/channels/${LINE_ID}`, async (route) => {
    await gate;
    return route.fallback();
  });
  await page.goto(EDIT);
  await expect(page.getByRole('status')).toContainText(T('loading'));
  await expect(page.getByRole('switch')).toHaveCount(0);
  release();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Shop LINE');
});
