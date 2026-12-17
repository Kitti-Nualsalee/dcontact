import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { homeNavigation } from './support/home-navigation.js';
import { th } from './support/catalog';
test.use({ locale: 'th-TH' });

/** An Admin sees and revokes the D-Phones of a user (ADR-039 item 4) in the user's detail */
const USER_ID = '10000000-0000-4000-8000-000000000511';
const NAME = 'Phone Employee';
const device = (index: number, online = false) => ({
  deviceId: `10000000-0000-4000-8000-0000000006${String(index).padStart(2, '0')}`,
  kind: index % 2 ? 'mobile' : 'desktop',
  label: `D-Phone ${index}`,
  appVersion: '0.1.0',
  online,
  lastSeenAt: new Date(Date.UTC(2026, 11, 17, 8, index)).toISOString(),
});

async function open(
  page: Page,
  answer: (
    path: string,
    method: string,
  ) => { status?: number; json: Record<string, unknown> } | undefined,
) {
  const user = {
    id: USER_ID,
    displayName: NAME,
    email: 'phone@example.test',
    username: 'phone@example.test',
    role: 'EMPLOYEE',
    teamId: null,
    extensionRef: '1301',
    configRevision: 4,
    accountState: 'ACTIVE',
    provisioningState: 'PROVISIONED',
    activationState: 'ACTIVATED',
    isActive: true,
    operationId: null,
    commandId: null,
  };
  await page.route('**/api/v1/me/navigation**', (route) =>
    route.fulfill({ json: homeNavigation(['admin'], true) }),
  );
  await page.route('**/api/v1/tenant-voice/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.split('/tenant-voice/')[1]!;
    const own = answer(path, request.method());
    if (own) return route.fulfill(own);
    if (path === 'capabilities')
      return route.fulfill({ json: { canWrite: true, peopleProvisioning: { ready: true } } });
    if (path === 'teams' || path === 'extension-pool')
      return route.fulfill({ json: { items: [] } });
    if (path === 'people/users')
      return route.fulfill({ json: { items: [user], nextCursor: null } });
    if (path === `people/users/${USER_ID}`) return route.fulfill({ json: user });
    return route.fulfill({ status: 404, json: { code: 'RESOURCE_NOT_FOUND' } });
  });
  await page.goto('/?view=tenant-people&tenant=demo');
  await page
    .getByRole('button', { name: `${th('tenantPeople:directory.open')} ${NAME}`, exact: true })
    .click();
  await expect(page.getByRole('heading', { name: NAME })).toBeVisible();
}

test('an Admin revokes a device of a user whose account is full', async ({ page }) => {
  let devices = Array.from({ length: 10 }, (_, index) => device(index, index === 0));
  const revoked: string[] = [];
  await open(page, (path, method) => {
    if (path === `people/users/${USER_ID}/devices`) return { json: { devices, deviceLimit: 10 } };
    const id = /devices\/([^/]+)\/revoke$/.exec(path)?.[1];
    if (!id || method !== 'POST') return undefined;
    revoked.push(id);
    if (revoked.length === 1) return { status: 409, json: { code: 'VOICE_DEVICE_BUSY' } };
    devices = devices.filter((item) => item.deviceId !== id);
    return { json: { revoked: true } };
  });
  const card = page.getByRole('region', { name: th('tenantPeople:devices.title') });
  await expect(card).toContainText(th('tenantPeople:devices.count', { count: 10, limit: 10 }));
  await expect(card).toContainText(th('tenantPeople:devices.full'));
  await expect(card.getByRole('listitem')).toHaveCount(10);
  if (process.env.PEOPLE_EVIDENCE_DIR) {
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.PEOPLE_EVIDENCE_DIR}/people-devices.png` });
  }

  await card
    .getByRole('button', { name: th('tenantPeople:devices.revokeLabel', { label: 'D-Phone 3' }) })
    .click();
  const confirm = page.getByRole('alertdialog', {
    name: th('tenantPeople:devices.confirmTitle', { label: 'D-Phone 3', name: NAME }),
  });
  await expect(confirm).toContainText(th('tenantPeople:devices.confirmLost'));
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual([]);
  if (process.env.PEOPLE_EVIDENCE_DIR)
    await page.screenshot({ path: `${process.env.PEOPLE_EVIDENCE_DIR}/people-confirm.png` });
  const submit = confirm.getByRole('button', {
    name: th('tenantPeople:devices.confirm'),
    exact: true,
  });
  await submit.click();
  // refused while the user works on it: the dialog stays with the reason
  await expect(confirm.getByRole('alert')).toHaveText(
    th('tenantPeople:devices.errors.VOICE_DEVICE_BUSY'),
  );
  // the keyboard stays on the button, so Enter tries again
  await expect(submit).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirm).toHaveCount(0);
  await expect(card.getByRole('listitem')).toHaveCount(9);
  await expect(card.getByRole('status')).toHaveText(
    th('tenantPeople:devices.done', { label: 'D-Phone 3' }),
  );
  await expect(card.getByRole('heading')).toBeFocused();
  await expect(card.getByRole('status')).toBeInViewport({ ratio: 1 });
  if (process.env.PEOPLE_EVIDENCE_DIR)
    await page.screenshot({ path: `${process.env.PEOPLE_EVIDENCE_DIR}/people-done.png` });
  expect(revoked).toEqual([device(3).deviceId, device(3).deviceId]);
});

test('a device already gone closes the confirmation and says so on the card', async ({ page }) => {
  let devices = [device(1), device(2)];
  await open(page, (path) => {
    if (path === `people/users/${USER_ID}/devices`) return { json: { devices, deviceLimit: 10 } };
    if (!path.endsWith('/revoke')) return undefined;
    devices = [device(2)];
    return { status: 404, json: { code: 'DEVICE_UNKNOWN' } };
  });
  const card = page.getByRole('region', { name: th('tenantPeople:devices.title') });
  await card
    .getByRole('button', { name: th('tenantPeople:devices.revokeLabel', { label: 'D-Phone 1' }) })
    .click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: th('tenantPeople:devices.confirm'), exact: true })
    .click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(card.getByRole('alert')).toHaveText(
    th('tenantPeople:devices.errors.DEVICE_UNKNOWN'),
  );
  await expect(card.getByRole('listitem')).toHaveCount(1);
});

test('the card: no devices, a failed load with retry, and hidden without a Device Hub', async ({
  page,
}) => {
  let mode: 'fail' | 'empty' | 'off' = 'fail';
  await open(page, (path) => {
    if (path !== `people/users/${USER_ID}/devices`) return undefined;
    if (mode === 'fail') return { status: 500, json: { code: 'INTERNAL_ERROR' } };
    if (mode === 'off') return { status: 503, json: { code: 'CAPABILITY_NOT_READY' } };
    return { json: { devices: [], deviceLimit: 10 } };
  });
  const card = page.getByRole('region', { name: th('tenantPeople:devices.title') });
  await expect(card.getByRole('alert')).toContainText(th('tenantPeople:devices.loadFailed'));
  mode = 'empty';
  await card.getByRole('button', { name: th('tenantPeople:devices.retry'), exact: true }).click();
  await expect(card).toContainText(th('tenantPeople:devices.empty'));
  await expect(card.getByRole('heading')).toBeFocused();
  mode = 'off';
  await page.getByRole('button', { name: th('tenantPeople:detail.back') }).click();
  await page
    .getByRole('button', { name: `${th('tenantPeople:directory.open')} ${NAME}`, exact: true })
    .click();
  await expect(page.getByRole('heading', { name: NAME })).toBeVisible();
  await expect(card).toHaveCount(0);
});
