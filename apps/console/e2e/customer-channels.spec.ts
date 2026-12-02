import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { en, th } from './support/catalog';
import {
  NEW_ID,
  WIDGET_ID,
  WIDGET_ID_2,
  lineChannel,
  mockChannels,
  navigationWithChannels,
  pngFile,
  widget,
  type MockState,
} from './support/channels-mock';

const T = (key: string, options?: Record<string, unknown>) =>
  th(`customerChannels:${key}`, options);
const W = (key: string, options?: Record<string, unknown>) => th(`webchat:${key}`, options);
const L = (key: string, options?: Record<string, unknown>) => th(`lineChannel:${key}`, options);

/**
 * #1095: Customer channels — the list, the type picker, the create and edit pages, icons and the Agent chat cap.
 * The APIs are mocked with page.route (permissions, revisions and the LINE token check are covered by the API integration)
 */
test.use({ locale: 'th-TH' });

const state = (change: Partial<MockState> = {}): MockState => ({
  widgets: [
    widget(),
    widget({
      id: WIDGET_ID_2,
      displayName: 'Blog',
      allowedOrigins: [],
      enabled: false,
      queueId: null,
    }),
  ],
  channels: [lineChannel()],
  chat: { revision: 2, maxChatsPerAgent: 3 },
  ...change,
});

const LIST = '/?view=customer-channels&tenant=demo';

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    result.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
}

test('the list shows every channel of both types, with the menu item, and has no serious a11y issue', async ({
  page,
}) => {
  await mockChannels(page, state());
  await page.route('**/api/v1/me/navigation**', (route) =>
    route.fulfill({ json: navigationWithChannels() }),
  );
  await page.goto(LIST);
  await expect(
    page.getByRole('link', { name: th('common:navigation.apps.customerChannels') }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
  await expect(page.getByRole('heading', { name: T('count', { count: 3 }) })).toBeVisible();
  const rows = page.getByRole('row');
  // header + Web Chat (by name) + LINE
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(1)).toContainText('Blog');
  await expect(rows.nth(1)).toContainText(T('target.noOrigin'));
  await expect(rows.nth(1)).toContainText(T('noQueue'));
  await expect(rows.nth(2)).toContainText('Shop site');
  await expect(rows.nth(2)).toContainText('https://shop.example.com');
  await expect(rows.nth(2)).toContainText('Online Sales');
  await expect(rows.nth(3)).toContainText('Shop LINE');
  await expect(rows.nth(3)).toContainText('Demo Shop');
  await expect(page.getByRole('spinbutton', { name: T('capacity.label') })).toHaveValue('3');
  await axe(page);
});

test('the old Web Chat and LINE addresses open the list', async ({ page }) => {
  await mockChannels(page, state());
  await page.goto('/?view=webchat-settings&tenant=demo');
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
  await expect(page).toHaveURL(/view=customer-channels/);
  await page.goto('/?view=line-settings&tenant=demo');
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
  await expect(page).toHaveURL(/view=customer-channels/);
});

test('add channel opens a picker when two types are on and goes straight to the form with one', async ({
  page,
}) => {
  await mockChannels(page, state());
  await page.goto(LIST);
  await page.getByRole('button', { name: T('add') }).click();
  const dialog = page.getByRole('dialog', { name: T('picker.title') });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: new RegExp(T('types.webchat.label')) }),
  ).toBeFocused();
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: T('add') })).toBeFocused();
  await page.getByRole('button', { name: T('add') }).click();
  await dialog.getByRole('button', { name: new RegExp(T('types.line.label')) }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: T('detail.newTitle', { type: 'LINE' }) }),
  ).toBeVisible();
  await expect(page).toHaveURL(/type=line&new=1/);

  // LINE is off here (404): the type is not offered at all
  await page.unrouteAll();
  await mockChannels(page, state({ channels: null }));
  await page.goto(LIST);
  await page.getByRole('button', { name: T('add') }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: T('detail.newTitle', { type: 'Web Chat' }) }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('creating a Web Chat sends the fields first, then the icon, and Back returns to the list', async ({
  page,
}) => {
  const data = state();
  const writes = await mockChannels(page, data);
  await page.goto(LIST);
  await page.getByRole('button', { name: T('add') }).click();
  await page.getByRole('button', { name: new RegExp(T('types.webchat.description')) }).click();
  const name = page.getByRole('textbox', { name: T('identity.name') });
  await expect(name).toBeEmpty();
  await expect(
    page.getByText(T('identity.nameHint', { count: 0, limit: 60 }), { exact: false }),
  ).toBeVisible();
  // no cap field on the form any more
  await expect(page.getByRole('spinbutton', { name: T('capacity.label') })).toHaveCount(0);
  await page.getByRole('button', { name: T('detail.create') }).click();
  await expect(page.getByText(T('identity.nameRequired'))).toBeVisible();
  await expect(name).toBeFocused();
  expect(writes).toHaveLength(0);

  await name.fill('  New shop  ');
  await expect(page.getByText('8 / 60', { exact: false })).toBeVisible();
  await page.locator('input[type=file]').setInputFiles(pngFile('shop.png'));
  await expect(page.getByText(T('identity.iconStaged', { file: 'shop.png' }))).toBeVisible();
  await page.getByRole('button', { name: new RegExp(W('routing.queuePlaceholder')) }).click();
  await page.getByRole('option', { name: /Online Sales/ }).click();
  await page.getByRole('textbox', { name: W('origins.newLabel') }).fill('https://new.example.com');
  await page.getByRole('button', { name: W('origins.add') }).click();
  await page.getByText(W('state.toggle'), { exact: true }).click();
  await page.getByRole('button', { name: T('detail.create') }).click();

  await expect(page.getByText(T('detail.created', { name: 'New shop' }))).toBeVisible();
  expect(writes.map((write) => `${write.method} ${write.path}`)).toEqual([
    'POST ',
    `PUT /${NEW_ID}/icon`,
  ]);
  expect(writes[0]!.body).toEqual({
    displayName: 'New shop',
    enabled: true,
    queueId: 'q-sales',
    allowedOrigins: ['https://new.example.com'],
    greetingTh: '',
    greetingEn: '',
    idleTimeoutSec: 600,
    // made once for this form: a create sent again finds the widget it made
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect(writes[1]!.contentType).toBe('image/png');
  await expect(page).toHaveURL(new RegExp(`type=webchat&id=${NEW_ID}`));
  await expect(page.getByRole('heading', { level: 1 })).toContainText('New shop');
  await expect(page.getByLabel(W('snippet.label'))).toContainText(`data-widget="${NEW_ID}"`);
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();

  // Back goes to the list, not to the create form
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(5);
});

test('the create button is disabled while saving so one click makes one channel', async ({
  page,
}) => {
  await mockChannels(page, state());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/v1/webchat/widgets', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await gate;
    return route.fallback();
  });
  await page.goto(`${LIST}&type=webchat&new=1`);
  await page.getByRole('textbox', { name: T('identity.name') }).fill('Once');
  const create = page.getByRole('button', { name: T('detail.create') });
  await create.click();
  await expect(page.getByRole('button', { name: W('saving') })).toBeDisabled();
  release();
  await expect(page.getByText(T('detail.created', { name: 'Once' }))).toBeVisible();
});

test('editing a channel: Back with unsaved changes asks first and can keep editing', async ({
  page,
}) => {
  await mockChannels(page, state());
  await page.goto(LIST);
  await page.getByRole('button', { name: 'Shop site', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Shop site');
  await page.getByRole('textbox', { name: T('identity.name') }).fill('Shop site 2');
  await page.getByRole('button', { name: T('detail.back'), exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: T('discard.title') });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Shop site');
  await expect(dialog.getByRole('button', { name: T('discard.keep') })).toBeFocused();
  await dialog.getByRole('button', { name: T('discard.keep') }).click();
  await expect(page.getByRole('textbox', { name: T('identity.name') })).toHaveValue('Shop site 2');
  await page.getByRole('button', { name: T('detail.back'), exact: true }).click();
  await dialog.getByRole('button', { name: T('discard.confirm') }).click();
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
  // focus returns to the row that was open
  await expect(page.getByRole('button', { name: 'Shop site', exact: true })).toBeFocused();
});

test('a saved change is sent with the revision and an unknown id shows "not found"', async ({
  page,
}) => {
  const writes = await mockChannels(page, state());
  await page.goto(`${LIST}&type=webchat&id=${WIDGET_ID}`);
  await page.getByRole('textbox', { name: T('identity.name') }).fill('Renamed');
  await page.getByRole('button', { name: W('save'), exact: true }).click();
  await expect(page.getByText(T('detail.saved', { name: 'Renamed' }))).toBeVisible();
  expect(writes[0]).toMatchObject({
    method: 'PUT',
    path: `/${WIDGET_ID}`,
    body: { displayName: 'Renamed', expectedRevision: 4, idleTimeoutSec: 900 },
  });
  await page.goto(`${LIST}&type=webchat&id=aaaaaaaa-0000-4000-8000-000000000000`);
  await expect(page.getByText(T('detail.notFound'))).toBeVisible();
  await page.getByRole('button', { name: T('detail.back'), exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
});

test('icons: wrong type and size are refused on the spot, a saved icon can be removed', async ({
  page,
}) => {
  const data = state({
    widgets: [widget({ hasIcon: true, iconUpdatedAt: '2026-12-01T03:00:00.000Z' })],
  });
  const writes = await mockChannels(page, data);
  await page.goto(`${LIST}&type=webchat&id=${WIDGET_ID}`);
  const input = page.locator('input[type=file]');
  await input.setInputFiles({
    name: 'a.gif',
    mimeType: 'image/gif',
    buffer: Buffer.from('GIF89a'),
  });
  await expect(page.getByText(T('identity.iconType'))).toBeVisible();
  await input.setInputFiles({
    name: 'big.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(70 * 1024),
  });
  await expect(page.getByText(T('identity.iconSize', { size: 70 }))).toBeVisible();
  // the saved image is untouched and nothing is sent
  expect(writes).toHaveLength(0);
  await expect(page.locator('main img')).toHaveCount(2);

  await page.getByRole('button', { name: T('identity.iconRemove') }).click();
  await expect(page.getByText(T('identity.iconWillRemove'))).toBeVisible();
  // the Remove button is gone: focus moves to the one that chooses a file
  await expect(page.getByRole('button', { name: T('identity.iconChoose') })).toBeFocused();
  // a refused file does not hide what the draft will do
  await input.setInputFiles({
    name: 'a.gif',
    mimeType: 'image/gif',
    buffer: Buffer.from('GIF89a'),
  });
  await expect(page.getByText(T('identity.iconType'))).toBeVisible();
  await expect(page.getByText(T('identity.iconWillRemove'))).toBeVisible();
  await page.getByRole('button', { name: W('save'), exact: true }).click();
  await expect(page.getByText(T('detail.saved', { name: 'Shop site' }))).toBeVisible();
  // only the icon changed: the fields are not saved again
  expect(writes.map((write) => `${write.method} ${write.path}`)).toEqual([
    `DELETE /${WIDGET_ID}/icon`,
  ]);
  await expect(page.locator('main img')).toHaveCount(0);
});

test('a server-refused icon shows its reason; an icon that fails to upload keeps the file for a retry', async ({
  page,
}) => {
  const data = state();
  await mockChannels(page, data);
  await page.goto(`${LIST}&type=webchat&id=${WIDGET_ID}`);
  data.failIcon = { status: 415, body: { code: 'ICON_TYPE_REJECTED' } };
  await page.locator('input[type=file]').setInputFiles(pngFile());
  await page.getByRole('button', { name: W('save'), exact: true }).click();
  await expect(page.getByText(T('identity.iconRejected'))).toBeVisible();

  data.failIcon = { status: 422, body: { code: 'ICON_DIMENSIONS_REJECTED' } };
  await page.locator('input[type=file]').setInputFiles(pngFile());
  await page.getByRole('button', { name: W('save'), exact: true }).click();
  await expect(page.getByText(T('identity.iconDimensions'))).toBeVisible();

  data.failIcon = { status: 503, body: {} };
  await page.locator('input[type=file]').setInputFiles(pngFile('keep.png'));
  await page.getByRole('button', { name: W('save'), exact: true }).click();
  // only the icon changed, so nothing was saved: no "fields saved" banner and no success toast
  await expect(page.getByText(T('identity.iconPartial'))).toHaveCount(0);
  await expect(page.getByText(T('detail.saved', { name: 'Shop site' }))).toHaveCount(0);
  await expect(page.getByText(T('identity.iconStaged', { file: 'keep.png' }))).toBeVisible();
  data.failIcon = undefined;
  await page.getByRole('button', { name: W('save'), exact: true }).click();
  await expect(page.locator('main img')).toHaveCount(2);
});

test('LINE: a duplicate Channel ID and a duplicate bot each show under their own field', async ({
  page,
}) => {
  const data = state();
  await mockChannels(page, data);
  await page.goto(`${LIST}&type=line&new=1`);
  await page.getByRole('textbox', { name: T('identity.name') }).fill('Second OA');
  await page.getByRole('textbox', { name: L('connection.channelId') }).fill('1234567890');
  data.failWrite = {
    status: 409,
    body: { code: 'DUPLICATE_LINE_CHANNEL', field: 'lineChannelId' },
  };
  await page.getByRole('button', { name: T('detail.create') }).click();
  await expect(page.getByText(L('errors.channelIdDuplicate'))).toBeVisible();
  await expect(page.getByRole('textbox', { name: L('connection.channelId') })).toBeFocused();
  data.failWrite = { status: 409, body: { code: 'DUPLICATE_LINE_CHANNEL', field: 'accessToken' } };
  await page.getByRole('button', { name: T('detail.create') }).click();
  await expect(page.getByText(L('errors.tokenDuplicate'))).toBeVisible();
  data.failWrite = { status: 409, body: { code: 'CHANNEL_LIMIT_REACHED' } };
  await page.getByRole('button', { name: T('detail.create') }).click();
  await expect(page.getByRole('alert').filter({ hasText: T('detail.limitReached') })).toBeVisible();
});

test('a name with a line break says so instead of "too long"', async ({ page }) => {
  await mockChannels(page, state());
  await page.goto(`${LIST}&type=webchat&new=1`);
  await page.getByRole('textbox', { name: T('identity.name') }).fill('Shop\u0007site');
  await page.getByRole('button', { name: T('detail.create') }).click();
  await expect(page.getByText(T('identity.nameInvalid'))).toBeVisible();
  await expect(page.getByText(T('identity.nameTooLong', { limit: 60 }))).toHaveCount(0);
});

test('a Supervisor who opens the create address lands on the list', async ({ page }) => {
  await mockChannels(page, state({ canEdit: false }));
  await page.goto(`${LIST}&type=webchat&new=1`);
  await expect(page.getByRole('heading', { level: 1, name: T('title') })).toBeVisible();
  await expect(page).not.toHaveURL(/new=1/);
  await page.goBack();
  await expect(page).not.toHaveURL(/new=1/);
});

test('empty list: Admin gets the add button, Supervisor the explanation', async ({ page }) => {
  await mockChannels(page, state({ widgets: [], channels: [] }));
  await page.goto(LIST);
  await expect(page.getByRole('heading', { name: T('empty.title') })).toBeVisible();
  await expect(page.getByRole('button', { name: T('add') })).toHaveCount(1);
  await page.unrouteAll();
  await mockChannels(page, state({ widgets: [], channels: [], canEdit: false }));
  await page.goto(LIST);
  await expect(page.getByText(T('empty.supervisor'))).toBeVisible();
  await expect(page.getByRole('button', { name: T('add') })).toHaveCount(0);
  await axe(page);
});

test('Supervisor sees the list and the cap read-only', async ({ page }) => {
  await mockChannels(page, state({ canEdit: false }));
  await page.goto(LIST);
  await expect(page.getByText(T('readOnly'))).toBeVisible();
  await expect(page.getByRole('button', { name: T('add') })).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: T('capacity.label') })).toBeDisabled();
  await expect(page.getByRole('button', { name: T('capacity.save') })).toHaveCount(0);
  await page.getByRole('button', { name: 'Shop LINE' }).click();
  await expect(page.getByText(L('readOnly'))).toBeVisible();
  await expect(page.getByRole('textbox', { name: T('identity.name') })).toBeDisabled();
  await expect(page.getByRole('button', { name: T('identity.iconChoose') })).toHaveCount(0);
  await axe(page);
});

test('failures: one type failing shows a partial banner; all failing shows an error with retry', async ({
  page,
}) => {
  const data = state({ failList: { line: 500 } });
  await mockChannels(page, data);
  await page.goto(LIST);
  await expect(
    page.getByRole('alert').filter({ hasText: T('partial', { type: 'LINE' }) }),
  ).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(3);
  data.failList = { webchat: 500, line: 500 };
  await page.goto(LIST);
  await expect(page.getByRole('alert').filter({ hasText: T('loadFailed') })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  data.failList = undefined;
  await page.getByRole('button', { name: T('retryLoad') }).click();
  await expect(page.getByRole('row')).toHaveCount(4);
});

test('403 on every type shows the no-access notice; 404 on every type shows "none enabled"', async ({
  page,
}) => {
  await mockChannels(page, state({ failList: { webchat: 403, line: 403 } }));
  await page.goto(LIST);
  await expect(page.getByRole('heading', { name: T('forbidden.title') })).toBeVisible();
  await page.unrouteAll();
  await mockChannels(page, state({ widgets: null, channels: null, chat: null }));
  await page.goto(LIST);
  await expect(page.getByRole('heading', { name: T('noneEnabled.title') })).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: T('capacity.label') })).toHaveCount(0);
});

test('the Agent chat cap saves only when changed and reports a wrong or stale value', async ({
  page,
}) => {
  const data = state();
  const writes = await mockChannels(page, data);
  await page.goto(LIST);
  const field = page.getByRole('spinbutton', { name: T('capacity.label') });
  const save = page.getByRole('button', { name: T('capacity.save') });
  await expect(save).toBeDisabled();
  await field.fill('12');
  await save.click();
  await expect(page.getByText(T('capacity.range'))).toBeVisible();
  expect(writes).toHaveLength(0);
  await field.fill('5');
  await save.click();
  await expect(page.getByText(T('capacity.saved'))).toBeVisible();
  expect(writes[0]!.body).toEqual({ expectedRevision: 2, maxChatsPerAgent: 5 });
  await expect(save).toBeDisabled();
  data.failChatWrite = { status: 409, body: { code: 'REVISION_CONFLICT' } };
  await field.fill('6');
  await save.click();
  await expect(page.getByText(T('capacity.conflict'))).toBeVisible();
});

test.describe('English', () => {
  test.use({ locale: 'en-US' });
  test('the list and a create page read in English', async ({ page }) => {
    await mockChannels(page, state());
    await page.goto(`${LIST}`);
    await expect(
      page.getByRole('heading', { level: 1, name: en('customerChannels:title') }),
    ).toBeVisible();
    await page.getByRole('button', { name: en('customerChannels:add') }).click();
    await expect(
      page.getByRole('dialog', { name: en('customerChannels:picker.title') }),
    ).toBeVisible();
  });
});
