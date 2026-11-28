import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { th } from './catalog';

/**
 * #1073 the Agent's own shifts in the Workspace: the tab appears only when the deployment has WFM scheduling
 * on, shows the shift under way and the next one with their parts, calls out a site whose clock differs,
 * and recovers from a failed load. The API is simulated by routes; publishing and the rules behind it are
 * covered by the API integration tests. `SHIFTS_EVIDENCE_DIR=<dir>` saves screenshots for the PR.
 */
test.use({ locale: 'th-TH', timezoneId: 'Asia/Bangkok', viewport: { width: 1280, height: 800 } });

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

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** midnight UTC of the Bangkok calendar date `days` from today */
function bangkokDay(days: number): number {
  const today = new Date(Date.now() + 7 * HOUR).toISOString().slice(0, 10);
  return Date.parse(`${today}T00:00:00Z`) + days * 24 * HOUR;
}

function shifts() {
  const now = Date.now();
  // tomorrow 09:00–18:00 in Bangkok (UTC+7), lunch 13:00–14:00 and a tenant's own activity
  const tomorrow = bangkokDay(1) + 2 * HOUR;
  // in three days, 10:00–19:00 in Singapore (UTC+8) = 09:00–18:00 in Bangkok
  const singapore = bangkokDay(3) + 2 * HOUR;
  return [
    {
      id: 'shift-now',
      siteId: 'site-hq',
      siteName: 'HQ',
      timezone: 'Asia/Bangkok',
      dateLocal: iso(now).slice(0, 10),
      startUtc: iso(now - HOUR),
      endUtc: iso(now + 7 * HOUR),
      templateCode: 'D1',
      segments: [],
    },
    {
      id: 'shift-tomorrow',
      siteId: 'site-hq',
      siteName: 'HQ',
      timezone: 'Asia/Bangkok',
      dateLocal: iso(tomorrow).slice(0, 10),
      startUtc: iso(tomorrow),
      endUtc: iso(tomorrow + 9 * HOUR),
      templateCode: 'D1',
      segments: [
        { activity: 'LUNCH', startUtc: iso(tomorrow + 4 * HOUR), endUtc: iso(tomorrow + 5 * HOUR) },
        {
          activity: 'COACHING',
          startUtc: iso(tomorrow + 7 * HOUR),
          endUtc: iso(tomorrow + 7.5 * HOUR),
        },
      ],
    },
    {
      id: 'shift-singapore',
      siteId: 'site-sg',
      siteName: 'Singapore',
      timezone: 'Asia/Singapore',
      dateLocal: iso(singapore).slice(0, 10),
      startUtc: iso(singapore),
      endUtc: iso(singapore + 9 * HOUR),
      templateCode: 'S1',
      segments: [],
    },
  ];
}

async function open(page: Page, options: { enabled?: boolean; failFirst?: boolean } = {}) {
  const server = { requests: 0 };
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ json: navigation }));
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: {
          voiceWrapupV1: 1,
          ...(options.enabled === false ? {} : { wfmMyShiftsV1: 1 }),
        },
        agent: {
          id: 'agent-1000',
          displayName: 'Somying Jaidee',
          extension: '1000',
          state: 'AVAILABLE',
        },
        interaction: null,
      },
    }),
  );
  await page.route('**/api/v1/wfm/my-shifts', (route) => {
    server.requests += 1;
    if (options.failFirst && server.requests === 1)
      return route.fulfill({ status: 503, json: { code: 'WFM_REQUEST_FAILED' } });
    return route.fulfill({ json: { items: shifts(), serverTime: new Date().toISOString() } });
  });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somying Jaidee')).toBeVisible();
  return server;
}

const shiftsTab = (page: Page) =>
  page
    .locator('.aw-v3-list-tabs')
    .getByRole('tab', { name: th('workspace:layout.list.shiftsTab') });

async function evidence(page: Page, name: string) {
  const dir = process.env.SHIFTS_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

test('the Agent sees the shift under way, the next one with its parts, and the time at another site', async ({
  page,
}) => {
  const server = await open(page);
  // nothing is read before the Agent opens the tab
  expect(server.requests).toBe(0);
  await shiftsTab(page).click();
  const panel = page.locator('.aw-v3-list-panel').filter({ has: page.locator('.aw-shift-items') });
  const rows = panel.locator('.aw-shift-item');
  await expect(rows).toHaveCount(3);
  await expect(
    panel.getByText(th('workspace:shifts.zoneNote', { zone: 'Asia/Bangkok' })),
  ).toBeVisible();
  await expect(panel.getByRole('heading', { level: 3 }).first()).toBeVisible();

  await expect(rows.nth(0)).toContainText(th('workspace:shifts.now'));
  await expect(rows.nth(0)).toContainText(th('workspace:shifts.meta', { code: 'D1', site: 'HQ' }));

  await expect(rows.nth(1)).toContainText(th('workspace:shifts.tomorrow'));
  await expect(rows.nth(1)).toContainText(th('workspace:shifts.next'));
  await expect(rows.nth(1)).toContainText('09:00–18:00');
  await expect(rows.nth(1)).toContainText(th('workspace:shifts.lengthHours', { count: 9 }));
  const parts = rows.nth(1).getByRole('list', { name: th('workspace:shifts.segmentsLabel') });
  await expect(parts.getByRole('listitem')).toHaveText([
    th('workspace:shifts.segment', {
      activity: th('workspace:shifts.activity.LUNCH'),
      start: '13:00',
      end: '14:00',
    }),
    // a tenant's own activity is shown by its code
    th('workspace:shifts.segment', { activity: 'COACHING', start: '16:00', end: '16:30' }),
  ]);
  // the HQ shifts are on the Agent's own clock: no site time
  await expect(rows.nth(1)).not.toContainText(
    th('workspace:shifts.siteClock', {
      site: 'HQ',
      start: '09:00',
      end: '18:00',
      zone: 'Asia/Bangkok',
    }),
  );

  await expect(rows.nth(2)).toContainText('09:00–18:00');
  await expect(rows.nth(2)).toContainText(
    th('workspace:shifts.siteClock', {
      site: 'Singapore',
      start: '10:00',
      end: '19:00',
      zone: 'Asia/Singapore',
    }),
  );
  await evidence(page, 'my-shifts');
  const axe = await new AxeBuilder({ page }).include('.aw-v3-list').analyze();
  expect(axe.violations).toEqual([]);
});

test('without WFM scheduling the tab is not there and nothing is requested', async ({ page }) => {
  const server = await open(page, { enabled: false });
  await expect(
    page
      .locator('.aw-v3-list-tabs')
      .getByRole('tab', { name: th('workspace:layout.list.callbacksTab') }),
  ).toHaveCount(0);
  await expect(shiftsTab(page)).toHaveCount(0);
  expect(server.requests).toBe(0);
});

test('a failed load says so and loads again on request', async ({ page }) => {
  await open(page, { failFirst: true });
  await shiftsTab(page).click();
  await expect(page.getByText(th('workspace:shifts.loadFailed'))).toBeVisible();
  await page.getByRole('button', { name: th('workspace:shifts.retry') }).click();
  await expect(page.locator('.aw-shift-item')).toHaveCount(3);
});
