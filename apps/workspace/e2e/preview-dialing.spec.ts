import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { th } from './catalog';

/**
 * #1086 preview dialing in the Workspace: the Agent takes the next customer of a campaign, sees who it is,
 * then skips with a reason or calls. The API is simulated by routes, so this checks the screen only; holding,
 * Governance and the managed call are covered by the dialer and API integration tests.
 * `PREVIEW_EVIDENCE_DIR=<dir>` saves screenshots for the PR.
 */
test.use({ locale: 'th-TH', viewport: { width: 1280, height: 800 } });

const navigation = {
  groups: [{ id: 'live', labelKey: 'navigation.groups.live' }],
  apps: [
    {
      id: 'agent-workspace',
      groupId: 'live',
      labelKey: 'navigation.apps.agentWorkspace',
      hostApp: 'workspace',
      path: '/',
    },
  ],
  areas: [
    {
      id: 'workspace',
      labelKey: 'navigation.areas.workspace',
      sections: [
        { id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'agent-workspace' }] },
      ],
    },
  ],
  pins: { appIds: ['agent-workspace'], source: 'TENANT', revision: 0 },
  limits: { maxPins: 15 },
  features: { shellV2: true },
};

const minutes = (value: number) => new Date(Date.now() + value * 60_000).toISOString();

function record(patch: Record<string, unknown> = {}) {
  return {
    id: 'rec-1',
    campaignId: 'camp-1',
    contactId: 'contact-1',
    status: 'HELD',
    attempts: 1,
    nextAttemptAt: null,
    lastReasonCode: 'NOT_CONNECTED',
    lastDisposition: null,
    version: 3,
    campaign: { id: 'camp-1', name: 'Overdue December', purpose: 'COLLECTION', maxAttempts: 3 },
    contactName: 'Anan Thongdee',
    numbers: [
      { identityId: 'id-mobile', value: '+66812345678', dialable: false },
      { identityId: 'id-internal', value: '1202', dialable: true },
    ],
    customerVisible: true,
    heldUntil: minutes(15),
    interactionId: null,
    ...patch,
  };
}

async function open(page: Page, options: { state?: string; queue?: Record<string, unknown>[] }) {
  const server = {
    held: null as Record<string, unknown> | null,
    queue: options.queue ?? [record()],
    commands: [] as { path: string; body: Record<string, unknown> }[],
  };
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ json: navigation }));
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1, outboundPreviewV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somying Jaidee',
          extension: '1000',
          state: options.state ?? 'BUSY',
        },
        interaction: null,
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/preview', (route) =>
    route.fulfill({ json: { record: server.held } }),
  );
  await page.route('**/api/v1/workspace/agent/preview/next', (route) => {
    server.held = server.held ?? server.queue.shift() ?? null;
    return route.fulfill({ json: { record: server.held } });
  });
  await page.route('**/api/v1/workspace/agent/preview/records/*/*', (route) => {
    const request = route.request();
    const [id, action] = new URL(request.url()).pathname.split('/').slice(-2);
    const body = request.postDataJSON() as Record<string, unknown>;
    server.commands.push({ path: `${id}/${action}`, body });
    server.held = null;
    return route.fulfill({ json: { record: { id, status: 'READY', version: 4 } } });
  });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somying Jaidee')).toBeVisible();
  await page
    .locator('.aw-v3-list-tabs')
    .getByRole('tab', { name: th('workspace:layout.list.previewTab') })
    .click();
  return server;
}

async function evidence(page: Page, name: string) {
  const dir = process.env.PREVIEW_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

test('the Agent takes the next customer, sees who it is and skips with a reason', async ({
  page,
}) => {
  const server = await open(page, {});
  await expect(page.getByText(th('workspace:preview.idle'))).toBeVisible();
  await page.getByRole('button', { name: th('workspace:preview.take') }).click();
  const panel = page.locator('.aw-preview');
  await expect(panel.getByRole('heading', { name: 'Anan Thongdee' })).toBeFocused();
  await expect(panel).toContainText('Overdue December');
  await expect(panel).toContainText(th('workspace:preview.purpose.COLLECTION'));
  await expect(panel).toContainText(th('workspace:preview.attempt', { count: 2, max: 3 }));
  await expect(panel).toContainText(th('workspace:preview.last.notConnected'));
  // only the internal number is offered
  await expect(panel).toContainText('1202');
  await expect(panel).not.toContainText('+66812345678');
  // the Agent is busy: calling waits and says why
  await expect(panel.getByText(th('workspace:preview.error.notReady'))).toBeVisible();
  await expect(
    panel.getByRole('button', {
      name: th('workspace:preview.dialLabel', { name: 'Anan Thongdee' }),
    }),
  ).toBeDisabled();
  await evidence(page, 'preview-held');
  const axe = await new AxeBuilder({ page }).include('.aw-v3-list').analyze();
  expect(axe.violations).toEqual([]);

  const skipButton = panel.getByRole('button', { name: th('workspace:preview.skip'), exact: true });
  await skipButton.click();
  const reasonPicker = panel.getByRole('button', {
    name: new RegExp(th('workspace:preview.skipReason')),
  });
  // the reason is asked in place, with focus on it
  await expect(reasonPicker).toBeFocused();
  await panel.getByRole('button', { name: th('workspace:preview.skipBack') }).click();
  await expect(skipButton).toBeFocused();
  await skipButton.click();
  await panel.getByRole('button', { name: th('workspace:preview.skipConfirm') }).click();
  await expect(panel.getByText(th('workspace:preview.skipReasonMissing'))).toBeVisible();
  await expect(reasonPicker).toBeFocused();
  expect(server.commands).toHaveLength(0);
  await panel.getByRole('button', { name: th('workspace:preview.skipReason') }).click();
  await page.getByRole('option', { name: th('workspace:preview.reason.NEEDS_INFO') }).click();
  await evidence(page, 'preview-skip');
  await panel.getByRole('button', { name: th('workspace:preview.skipConfirm') }).click();
  await expect.poll(() => server.commands.length).toBe(1);
  expect(server.commands[0]).toEqual({
    path: 'rec-1/skip',
    body: { expectedVersion: 3, reasonCode: 'NEEDS_INFO' },
  });
  // back to taking the next one, with focus on it
  await expect(page.locator('.aw-preview-take')).toBeFocused();
});

test('a Ready Agent calls the chosen number; nothing left says so', async ({ page }) => {
  const server = await open(page, { state: 'AVAILABLE' });
  await page.getByRole('button', { name: th('workspace:preview.take') }).click();
  const panel = page.locator('.aw-preview');
  await expect(
    panel.getByRole('button', {
      name: th('workspace:preview.dialLabel', { name: 'Anan Thongdee' }),
    }),
  ).toBeEnabled();
  // Governance moves the call: the record goes back and the panel offers the next one
  await page.unroute('**/api/v1/workspace/agent/preview/records/*/*');
  await page.route('**/api/v1/workspace/agent/preview/records/*/dial', (route) => {
    server.commands.push({
      path: 'rec-1/dial',
      body: route.request().postDataJSON() as Record<string, unknown>,
    });
    server.held = null;
    return route.fulfill({
      json: { status: 'DEFERRED', reasonCode: 'QUIET_HOURS', nextAttemptAt: minutes(60) },
    });
  });
  await panel
    .getByRole('button', { name: th('workspace:preview.dialLabel', { name: 'Anan Thongdee' }) })
    .click();
  await expect.poll(() => server.commands.length).toBe(1);
  expect(server.commands[0]).toEqual({
    path: 'rec-1/dial',
    body: { expectedVersion: 3, identityId: 'id-internal' },
  });
  await expect(page.locator('.aw-preview-take')).toBeFocused();
  await page.getByRole('button', { name: th('workspace:preview.take') }).click();
  await expect(page.getByText(th('workspace:preview.nothing'))).toBeVisible();
});

test('a customer the team may no longer see is shown without name or number and cannot be called', async ({
  page,
}) => {
  await open(page, {
    queue: [
      record({
        contactName: null,
        customerVisible: false,
        lastReasonCode: null,
        numbers: [{ identityId: 'id-internal', value: null, dialable: true }],
      }),
    ],
  });
  await page.getByRole('button', { name: th('workspace:preview.take') }).click();
  const panel = page.locator('.aw-preview');
  await expect(
    panel.getByRole('heading', { name: th('workspace:preview.customerHidden') }),
  ).toBeVisible();
  await expect(panel).toContainText(th('workspace:preview.numberHidden'));
  // the team lost the customer: calling is refused before it reaches the server
  await expect(panel.getByText(th('workspace:preview.notAllowedHint'))).toBeVisible();
  await expect(
    panel.getByRole('button', {
      name: th('workspace:preview.dialLabel', { name: th('workspace:preview.customerHidden') }),
    }),
  ).toBeDisabled();
});
