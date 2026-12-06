/**
 * #1129: a platform operator turns on outside calls for a tenant; an auditor only reads them
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { test } from './platform-test.js';
import commonTh from '../src/i18n/locales/th/common.json' with { type: 'json' };

const TENANT_ID = '00000002-0000-4000-8000-00000000beef';
const copy = commonTh.outboundVoice;

interface Settings {
  enabled: boolean;
  callerId: string | null;
  allowedCountryCodes: string[];
  revision: number;
  history: Record<string, unknown>[];
}

async function open(page: Page, role: 'platform_operator' | 'platform_auditor') {
  const settings: Settings = {
    enabled: false,
    callerId: null,
    allowedCountryCodes: ['66'],
    revision: 0,
    history: [],
  };
  const puts: Record<string, unknown>[] = [];
  const view = () => ({
    tenantId: TENANT_ID,
    tenantName: 'Demo Contact',
    tenantSlug: 'demo',
    sipDomain: 'dcontact.local',
    ...settings,
    updatedBy: settings.revision ? 'sub-e2e' : null,
    updatedAt: settings.revision ? '2026-12-03T03:00:00.000Z' : null,
    reason: null,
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
        expiresAt: '2026-12-03T04:00:00.000Z',
      });
    if (path === '/api/v1/tenants')
      return json(200, {
        items: [
          {
            tenantId: TENANT_ID,
            name: 'Demo Contact',
            slug: 'demo',
            primaryDomain: null,
            lifecycleStatus: 'ACTIVE',
            legacy: true,
            request: null,
            createdAt: '2026-11-01T00:00:00.000Z',
          },
        ],
        nextCursor: null,
      });
    if (path === `/api/v1/tenants/${TENANT_ID}/outbound-voice`) {
      if (request.method() === 'GET') return json(200, view());
      const body = request.postDataJSON() as Record<string, unknown>;
      puts.push(body);
      if (body.expectedRevision !== settings.revision)
        return json(409, {
          status: 409,
          code: 'REVISION_CONFLICT',
          title: 'conflict',
          correlationId: 'corr-e2e',
          retryable: false,
        });
      settings.revision += 1;
      settings.enabled = body.enabled as boolean;
      settings.callerId = body.callerId as string | null;
      settings.allowedCountryCodes = body.allowedCountryCodes as string[];
      settings.history.unshift({
        revision: settings.revision,
        enabled: settings.enabled,
        callerId: settings.callerId,
        allowedCountryCodes: settings.allowedCountryCodes,
        actorSubject: 'sub-e2e',
        reason: body.reason,
        occurredAt: '2026-12-03T03:00:00.000Z',
      });
      return json(200, view());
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
  return { puts, settings };
}

async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(results.violations.map((violation) => violation.id)).toEqual([]);
}

test('an operator turns on outside calls with a caller ID, countries and a reason', async ({
  page,
}) => {
  const { puts, settings } = await open(page, 'platform_operator');
  await page
    .getByRole('button', { name: copy.openFor.replace('{{name}}', 'Demo Contact') })
    .click();
  await expect(page).toHaveURL(new RegExp(`/tenants/${TENANT_ID}/outbound-voice$`));
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: copy.titleFor.replace('{{name}}', 'Demo Contact'),
    }),
  ).toBeFocused();
  await expect(page.getByText(copy.never)).toBeVisible();

  // turning on without a caller ID or reason is refused in the form
  const enabled = page.getByRole('checkbox', { name: copy.enabled });
  await enabled.focus();
  await enabled.press('Space');
  await expect(enabled).toBeChecked();
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.getByText(copy.invalid.callerIdRequired)).toBeVisible();
  await expect(page.getByLabel(copy.callerId)).toBeFocused();
  expect(puts).toHaveLength(0);

  await page.getByLabel(copy.callerId).fill('021000011');
  await page.getByLabel(copy.countries).fill('66, 65');
  await page.getByLabel(copy.reason).fill('ทดลอง sim carrier'); // allow-thai: Thai operator input
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.getByText(copy.saved.replace('{{revision}}', '1')).last()).toBeVisible();
  expect(puts).toEqual([
    {
      enabled: true,
      callerId: '021000011',
      allowedCountryCodes: ['66', '65'],
      reason: 'ทดลอง sim carrier', // allow-thai: Thai operator input
      expectedRevision: 0,
    },
  ]);
  await expect(page.getByRole('grid', { name: copy.history })).toContainText('021000011');
  await expect(page.getByRole('button', { name: copy.save })).toBeFocused();
  await expectAccessible(page);

  // someone else saved meanwhile: the operator's entries stay and the next save uses the new revision
  settings.revision = 5;
  await page.getByLabel(copy.countries).fill('66');
  await page.getByLabel(copy.reason).fill('drop 65');
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.getByText(/021000011/).first()).toBeVisible();
  await expect(page.getByLabel(copy.reason)).toHaveValue('drop 65');
  await expect(page.getByLabel(copy.countries)).toHaveValue('66');
  await page.getByRole('button', { name: copy.save }).click();
  await expect(page.getByText(copy.saved.replace('{{revision}}', '6')).last()).toBeVisible();
  expect(puts.at(-1)?.expectedRevision).toBe(5);
});

test('an auditor sees the settings read-only', async ({ page }) => {
  await open(page, 'platform_auditor');
  await page.goto(`/tenants/${TENANT_ID}/outbound-voice`);
  await expect(page.getByText(copy.readOnly)).toBeVisible();
  await expect(page.getByRole('button', { name: copy.save })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: copy.enabled })).toBeDisabled();
});
