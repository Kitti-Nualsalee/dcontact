/**
 * #1194: a platform operator adds a tenant to the SIP edge, a provider trunk and a number; an auditor only reads
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { test } from './platform-test.js';
import commonTh from '../src/i18n/locales/th/common.json' with { type: 'json' };

const copy = commonTh.voiceEdge;
const TENANT = {
  tenantId: '00000002-0000-4000-8000-00000000beef',
  tenantName: 'Demo Contact',
  tenantSlug: 'demo',
};

async function open(page: Page, role: 'platform_operator' | 'platform_auditor') {
  const state = {
    tenants: [] as Record<string, unknown>[],
    trunks: [] as Record<string, unknown>[],
    numbers: [] as Record<string, unknown>[],
    changes: [] as Record<string, unknown>[],
  };
  const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const overview = () => ({
    tenants: state.tenants,
    trunks: state.trunks.map((trunk) => ({
      ...trunk,
      numberCount: state.numbers.filter((number) => number.trunkId === trunk.id).length,
    })),
    numbers: state.numbers,
    availableTenants: state.tenants.length ? [] : [{ ...TENANT, sipDomain: 'dcontact.local' }],
    recentChanges: state.changes,
  });
  const change = (entity: string, entityKey: string, reason: unknown) =>
    state.changes.unshift({
      id: String(state.changes.length + 1),
      entity,
      entityKey,
      action: 'create',
      actor: 'sub-e2e',
      reason,
      changedFields: ['enabled'],
      occurredAt: '2026-12-13T03:00:00.000Z',
    });
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/v1/session')
      return json(200, {
        subject: 'sub-e2e',
        roles: [role],
        capabilities:
          role === 'platform_operator'
            ? ['CONTROL_PLANE_READ', 'PROVISIONING_MUTATE']
            : ['CONTROL_PLANE_READ'],
        mutations: role === 'platform_operator' ? 'ALLOWED' : 'NOT_GRANTED',
        expiresAt: '2026-12-13T04:00:00.000Z',
      });
    if (path === '/api/v1/tenants') return json(200, { items: [], nextCursor: null });
    if (path === '/api/v1/voice-edge') return json(200, overview());
    const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    writes.push({ method: request.method(), path, body });
    if (path === `/api/v1/voice-edge/tenants/${TENANT.tenantId}`) {
      state.tenants.push({
        sipDomain: 'dcontact.local',
        tenant: TENANT,
        maxChannels: body.maxChannels,
        enabled: body.enabled,
        revision: 1,
        updatedAt: '2026-12-13T03:00:00.000Z',
        numberCount: 0,
      });
      change('tenant_edge', 'dcontact.local', body.reason);
      return json(200, overview());
    }
    if (path === '/api/v1/voice-edge/trunks') {
      if (state.trunks.some((trunk) => trunk.sourceIp === body.sourceIp))
        return json(400, {
          status: 400,
          code: 'VALIDATION_FAILED',
          title: 'x',
          correlationId: 'corr-e2e',
          retryable: false,
          fieldErrors: { sourceIp: 'TAKEN' },
        });
      state.trunks.push({
        ...body,
        sipDomain: null,
        tenant: null,
        revision: 1,
        updatedAt: '2026-12-13T03:00:00.000Z',
      });
      change('trunk', String(body.id), body.reason);
      return json(201, overview());
    }
    if (path === '/api/v1/voice-edge/numbers') {
      state.numbers.push({
        e164: body.e164,
        sipDomain: 'dcontact.local',
        tenant: TENANT,
        trunkId: body.trunkId,
        routeTo: body.routeTo,
        routeKind: String(body.routeTo).startsWith('3') ? 'PHONE' : 'DIRECT_QUEUE',
        enabled: body.enabled,
        revision: 1,
        updatedAt: '2026-12-13T03:00:00.000Z',
      });
      change('number', String(body.e164), body.reason);
      return json(201, overview());
    }
    return json(404, {
      status: 404,
      code: 'NOT_FOUND',
      title: 'x',
      correlationId: null,
      retryable: false,
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: commonTh.navigation.voiceEdge }).click();
  await expect(page).toHaveURL(/\/voice-edge$/);
  return { writes, state };
}

async function choose(page: Page, label: string, option: string | RegExp) {
  await page
    .locator('.editor')
    .getByRole('button', { name: new RegExp(`${label}$`) })
    .click();
  await page.getByRole('option', { name: option }).click();
}

test('an operator puts a tenant on the edge, adds a provider trunk and a Phone number', async ({
  page,
}) => {
  const { writes } = await open(page, 'platform_operator');
  await expect(page.getByRole('heading', { level: 1, name: copy.title })).toBeFocused();
  await expect(page.getByText(copy.trunks.empty)).toBeVisible();

  await page.getByRole('button', { name: copy.tenants.add }).click();
  await expect(page.getByRole('heading', { level: 2, name: copy.tenants.addTitle })).toBeFocused();
  await choose(page, copy.tenants.tenant, /Demo Contact/);
  await page.locator('.editor').getByLabel(copy.tenants.maxChannels).fill('35');
  await page.locator('.editor').getByLabel(copy.reason).fill('onboard demo');
  await page.getByRole('button', { name: copy.save }).click();
  await expect(
    page.getByText(copy.tenants.saved.replace('{{name}}', 'Demo Contact')).last(),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: copy.tenants.add })).toBeFocused();

  // the form refuses a trunk without its fields, and focuses the first wrong one
  await page.getByRole('button', { name: copy.trunks.add }).click();
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.locator('.editor').getByLabel(copy.trunkForm.id)).toBeFocused();
  await expect(page.getByText(copy.invalid.trunkId)).toBeVisible();
  await page.locator('.editor').getByLabel(copy.trunkForm.id).fill('sim-carrier');
  await page.locator('.editor').getByLabel(copy.trunkForm.name).fill('Sim carrier');
  await page
    .locator('.editor')
    .getByLabel(copy.trunkForm.provider, { exact: true })
    .fill('Asterisk sim');
  await page.locator('.editor').getByLabel(copy.trunkForm.sourceIp).fill('192.168.31.208');
  await page.locator('.editor').getByLabel(copy.trunkForm.host).fill('192.168.31.208');
  await page.locator('.editor').getByLabel(copy.reason).fill('trunk provider จำลอง'); // allow-thai: Thai operator input
  await page.getByRole('button', { name: copy.save }).click();
  await expect(
    page.getByText(copy.trunks.saved.replace('{{name}}', 'Sim carrier')).last(),
  ).toBeVisible();
  await expect(page.getByRole('grid', { name: copy.trunks.title })).toContainText('Asterisk sim');

  await page.getByRole('button', { name: copy.numbers.add }).click();
  await page
    .locator('.editor')
    .getByLabel(copy.numberForm.e164, { exact: true })
    .fill('02-100 0012');
  await choose(page, copy.numberForm.tenant, /Demo Contact/);
  await choose(page, copy.numberForm.trunk, /Sim carrier/);
  await choose(page, copy.numberForm.route, copy.route.PHONE);
  await page.locator('.editor').getByLabel(copy.numberForm.phoneCode).fill('2002');
  await page.locator('.editor').getByLabel(copy.reason).fill('Phone line');
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.getByText(copy.invalid.routePhone)).toBeVisible();
  await page.locator('.editor').getByLabel(copy.numberForm.phoneCode).fill('3001');
  await page.getByRole('button', { name: copy.save }).click();
  await expect(
    page.getByText(copy.numbers.saved.replace('{{number}}', '021000012')).last(),
  ).toBeVisible();

  const numbers = page.getByRole('grid', { name: copy.numbers.title });
  await expect(numbers).toContainText('021000012');
  await expect(numbers).toContainText(copy.route.PHONE);
  await expect(page.getByRole('grid', { name: copy.changes.title })).toContainText('Phone line');
  expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual([
    `PUT /api/v1/voice-edge/tenants/${TENANT.tenantId}`,
    'POST /api/v1/voice-edge/trunks',
    'POST /api/v1/voice-edge/numbers',
  ]);
  expect(writes[2]!.body).toEqual({
    e164: '021000012',
    tenantId: TENANT.tenantId,
    trunkId: 'sim-carrier',
    routeTo: '3001',
    enabled: true,
    reason: 'Phone line',
  });
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(results.violations.map((violation) => violation.id)).toEqual([]);

  // a second trunk with the same source IP is refused by the server on that field
  await page.getByRole('button', { name: copy.trunks.add }).click();
  await page.locator('.editor').getByLabel(copy.trunkForm.id).fill('dup');
  await page.locator('.editor').getByLabel(copy.trunkForm.name).fill('Dup');
  await page.locator('.editor').getByLabel(copy.trunkForm.provider, { exact: true }).fill('Dup');
  await page.locator('.editor').getByLabel(copy.trunkForm.sourceIp).fill('192.168.31.208');
  await page.locator('.editor').getByLabel(copy.trunkForm.host).fill('10.0.0.1');
  await page.locator('.editor').getByLabel(copy.reason).fill('duplicate');
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.getByText(copy.server.sourceIpTaken)).toBeVisible();
  await expect(page.locator('.editor').getByLabel(copy.trunkForm.sourceIp)).toBeFocused();
});

test('an auditor sees the voice edge read-only', async ({ page }) => {
  await open(page, 'platform_auditor');
  await expect(page.getByText(copy.readOnly)).toBeVisible();
  await expect(page.getByRole('button', { name: copy.trunks.add })).toHaveCount(0);
  await expect(page.getByRole('button', { name: copy.numbers.add })).toHaveCount(0);
});
