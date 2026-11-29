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
  const server = {
    requests: 0,
    timeOff: [] as Record<string, unknown>[],
    sent: [] as Record<string, unknown>[],
  };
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
    const approved = server.timeOff.some((item) => item.status === 'APPROVED');
    const items = shifts().map((shift) =>
      shift.id === 'shift-tomorrow' ? { ...shift, onTimeOff: approved } : shift,
    );
    return route.fulfill({ json: { items, serverTime: new Date().toISOString() } });
  });
  await page.route('**/api/v1/wfm/my-adherence', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            siteName: 'HQ',
            dateLocal: '2027-01-04',
            adherencePct: 81.5,
            conformancePct: 98,
            exceptions: [{ startUtc: '2027-01-04T02:00:00Z', endUtc: '2027-01-04T02:20:00Z' }],
          },
        ],
      },
    }),
  );
  await page.route('**/api/v1/wfm/time-off-types', (route) =>
    route.fulfill({
      json: {
        items: [
          { code: 'ANNUAL', name: 'Annual leave', isPaid: true, isActive: true, builtIn: true },
          { code: 'SICK', name: 'Sick leave', isPaid: true, isActive: true, builtIn: true },
          { code: 'STUDY', name: 'Study leave', isPaid: false, isActive: true, builtIn: false },
        ],
      },
    }),
  );
  await page.route('**/api/v1/wfm/my-time-off', (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      server.sent.push(body);
      const created = {
        id: `off-${server.timeOff.length + 1}`,
        startLocal: null,
        endLocal: null,
        note: null,
        ...body,
        status: 'PENDING',
        version: 1,
        createdAt: new Date().toISOString(),
        decidedAt: null,
        decidedByName: null,
        decisionNote: null,
      };
      server.timeOff.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    return route.fulfill({ json: { items: server.timeOff } });
  });
  await page.route('**/api/v1/wfm/my-time-off/*/cancel', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    const item = server.timeOff.find((entry) => entry.id === id)!;
    Object.assign(item, { status: 'CANCELLED', version: Number(item.version) + 1 });
    return route.fulfill({ json: item });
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
  // #1080 the last days of adherence sit under the shifts
  const adherence = page.getByRole('region', { name: th('workspace:adherence.title') });
  await expect(adherence).toContainText(th('workspace:adherence.pct', { value: 81.5 }));
  await expect(adherence).toContainText(th('workspace:adherence.low'));
  await expect(adherence).toContainText(
    th('workspace:adherence.meta', {
      conformance: th('workspace:adherence.pct', { value: 98 }),
      count: 1,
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

test('the Agent asks for part of a day off, sees the decision, and can take an approved request back', async ({
  page,
}) => {
  const server = await open(page);
  await shiftsTab(page).click();
  await expect(page.getByText(th('workspace:timeOff.empty'))).toBeVisible();
  await page.getByRole('button', { name: th('workspace:timeOff.ask') }).click();
  const form = page.getByRole('form', { name: th('workspace:timeOff.formLabel') });
  // the first field takes focus when the form opens
  await expect(form.getByRole('button').first()).toBeFocused();
  // the checkbox input is visually hidden by React Aria: press its label
  await form.getByText(th('workspace:timeOff.partOfDay')).click();
  await form.getByLabel(th('workspace:timeOff.date')).fill('2027-01-05');
  await form.getByLabel(th('workspace:timeOff.startTime')).fill('17:00');
  await form.getByLabel(th('workspace:timeOff.endTime')).fill('13:00');
  await form.getByRole('button', { name: th('workspace:timeOff.send') }).click();
  // the end before the start is caught here; nothing is sent
  await expect(form.getByText(th('workspace:timeOff.error.invalid'))).toBeVisible();
  expect(server.sent).toEqual([]);
  await form.getByLabel(th('workspace:timeOff.endTime')).fill('18:00');
  await form.getByLabel(th('workspace:timeOff.note')).fill('Doctor');
  await form.getByRole('button', { name: th('workspace:timeOff.send') }).click();
  await expect(form).toBeHidden();
  expect(server.sent).toEqual([
    {
      typeCode: 'ANNUAL',
      startDate: '2027-01-05',
      endDate: '2027-01-05',
      startLocal: '17:00',
      endLocal: '18:00',
      note: 'Doctor',
    },
  ]);
  const requests = page.getByRole('list', { name: th('workspace:timeOff.listLabel') });
  await expect(requests.getByRole('listitem')).toHaveCount(1);
  await expect(requests).toContainText(th('workspace:timeOff.status.PENDING'));
  await expect(requests).toContainText(th('workspace:timeOff.types.ANNUAL'));

  // the team lead approves it elsewhere; the next read shows the decision and the shift it covers
  Object.assign(server.timeOff[0]!, {
    status: 'APPROVED',
    version: 2,
    decidedByName: 'Somchai Lead',
    decidedAt: new Date().toISOString(),
  });
  await page.getByRole('tab', { name: th('workspace:layout.list.open', { count: 0 }) }).click();
  await shiftsTab(page).click();
  await expect(requests).toContainText(th('workspace:timeOff.status.APPROVED'));
  await expect(requests).toContainText(th('workspace:timeOff.decidedBy', { name: 'Somchai Lead' }));
  await expect(
    page
      .locator('.aw-shift-item')
      .filter({ has: page.getByText(th('workspace:shifts.onTimeOff'), { exact: true }) }),
  ).toHaveCount(1);
  await evidence(page, 'my-time-off');
  const axe = await new AxeBuilder({ page }).include('.aw-v3-list').analyze();
  expect(axe.violations).toEqual([]);

  // by keyboard: the floating device-test chip sits over the bottom of the list at this size
  const cancel = requests.getByRole('button', { name: new RegExp(th('workspace:timeOff.cancel')) });
  await cancel.focus();
  await page.keyboard.press('Enter');
  // cancelling is confirmed in place; focus moves to "keep it"
  await expect(requests.getByRole('button', { name: th('workspace:timeOff.keep') })).toBeFocused();
  const confirm = requests.getByRole('button', { name: th('workspace:timeOff.confirmCancel') });
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(requests).toContainText(th('workspace:timeOff.status.CANCELLED'));
  await expect(page.getByRole('heading', { name: th('workspace:timeOff.title') })).toBeFocused();
});
