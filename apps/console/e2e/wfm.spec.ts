/**
 * #1073 WFM setup and schedules in the Console with a simulated API: the Admin adds a site, a rule set and a
 * shift template, then plans a week by hand, sees the rule problem the server reports, fixes it and publishes.
 * Rules, RLS and the agent's view are covered by the API integration tests. `WFM_EVIDENCE_DIR=<dir>` saves
 * screenshots for the PR.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { th } from './support/catalog';

test.use({ locale: 'th-TH', viewport: { width: 1440, height: 900 } });

type Json = Record<string, any>;

const SITE = '11111111-1111-4111-8111-111111111111';
const RULES = '22222222-2222-4222-8222-222222222222';
const DAY = '33333333-3333-4333-8333-333333333333';
const NIGHT = '44444444-4444-4444-8444-444444444444';
const SCHEDULE = '55555555-5555-4555-8555-555555555555';
const MALEE = '66666666-6666-4666-8666-666666666666';
const ANAN = '77777777-7777-4777-8777-777777777777';

interface Server {
  sites: Json[];
  ruleSets: Json[];
  templates: Json[];
  schedules: Json[];
  assignments: Json[];
  timeOff: Json[];
  writes: { method: string; path: string; body: Json }[];
}

function seeded(): Server {
  return {
    sites: [],
    ruleSets: [],
    templates: [],
    schedules: [],
    assignments: [],
    timeOff: [],
    writes: [],
  };
}

const activityTypes = [
  { code: 'WORK', name: 'Work', isPaid: true, isProductive: true, builtIn: true },
  { code: 'BREAK', name: 'Break', isPaid: true, isProductive: false, builtIn: true },
  { code: 'LUNCH', name: 'Lunch', isPaid: false, isProductive: false, builtIn: true },
];

const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** the rule the simulated server checks: a night shift followed by a day shift leaves too little rest */
function violations(server: Server): Json[] {
  return server.assignments
    .filter((item) => item.templateCode === 'N')
    .flatMap((night) =>
      server.assignments.some(
        (item) =>
          item.userId === night.userId &&
          item.dateLocal === addDays(night.dateLocal, 1) &&
          item.templateCode === 'D1',
      )
        ? [
            {
              code: 'MIN_REST_BETWEEN_SHIFTS',
              userId: night.userId,
              dateLocal: addDays(night.dateLocal, 1),
              limit: 11,
              actual: 2,
            },
          ]
        : [],
    );
}

function detail(server: Server) {
  const schedule = server.schedules[0]!;
  return {
    ...schedule,
    timezone: 'Asia/Bangkok',
    assignments: server.assignments,
    timeOff: server.timeOff
      .filter((item) => item.status === 'APPROVED')
      .map(({ userId, typeCode, startDate, endDate, startLocal, endLocal }) => ({
        userId,
        typeCode,
        startDate,
        endDate,
        startLocal,
        endLocal,
      })),
    violations: violations(server),
  };
}

async function mock(page: Page, server: Server) {
  await page.route('**/api/v1/wfm/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1/wfm', '');
    const method = request.method();
    const body = (method === 'GET' ? {} : request.postDataJSON()) as Json;
    if (method !== 'GET') server.writes.push({ method, path, body });

    if (path === '/sites' && method === 'GET')
      return route.fulfill({ json: { items: server.sites } });
    if (path === '/sites' && method === 'POST') {
      if (server.sites.some((site) => site.name === body.name))
        return route.fulfill({ status: 409, json: { code: 'NAME_TAKEN', field: 'name' } });
      const site = { id: SITE, version: 1, isActive: true, ...body };
      server.sites.push(site);
      return route.fulfill({ status: 201, json: site });
    }
    if (path === '/labor-rule-sets' && method === 'GET')
      return route.fulfill({ json: { items: server.ruleSets } });
    if (path === '/labor-rule-sets' && method === 'POST') {
      const ruleSet = { id: RULES, version: 1, ...body };
      server.ruleSets.push(ruleSet);
      return route.fulfill({ status: 201, json: ruleSet });
    }
    if (path === '/activity-types') return route.fulfill({ json: { items: activityTypes } });
    if (path === `/sites/${SITE}/shift-templates`)
      return route.fulfill({ json: { items: server.templates } });
    if (path === '/shift-templates' && method === 'POST') {
      const template = {
        id: body.code === 'N' ? NIGHT : DAY,
        version: 1,
        isActive: true,
        ...body,
      };
      server.templates.push(template);
      return route.fulfill({ status: 201, json: template });
    }
    if (path === '/agents')
      return route.fulfill({
        json: {
          items: [
            { userId: ANAN, displayName: 'Anan Thongdee', teamId: null },
            { userId: MALEE, displayName: 'Malee Jaidee', teamId: null },
          ],
        },
      });
    if (path === '/schedules' && method === 'GET')
      return route.fulfill({ json: { items: server.schedules } });
    if (path === '/schedules' && method === 'POST') {
      const schedule = {
        id: SCHEDULE,
        status: 'DRAFT',
        version: 1,
        publishedVersion: null,
        publishedAt: null,
        hasUnpublishedChanges: false,
        ...body,
      };
      server.schedules.push(schedule);
      return route.fulfill({ status: 201, json: schedule });
    }
    if (path === `/schedules/${SCHEDULE}`) return route.fulfill({ json: detail(server) });
    if (path === `/schedules/${SCHEDULE}/assignments`) {
      for (const change of body.changes as Json[]) {
        server.assignments = server.assignments.filter(
          (item) => !(item.userId === change.userId && item.dateLocal === change.dateLocal),
        );
        const template = server.templates.find((item) => item.id === change.templateId);
        if (template)
          server.assignments.push({
            userId: change.userId,
            dateLocal: change.dateLocal,
            templateId: template.id,
            templateCode: template.code,
            startLocal: template.startLocal,
            durationMin: template.durationMin,
            segments: template.segments,
          });
      }
      const schedule = server.schedules[0]!;
      schedule.version += 1;
      if (schedule.status === 'PUBLISHED') schedule.hasUnpublishedChanges = true;
      return route.fulfill({ json: detail(server) });
    }
    if (path === `/schedules/${SCHEDULE}/publish`) {
      const schedule = server.schedules[0]!;
      if (body.expectedVersion !== schedule.version)
        return route.fulfill({ status: 409, json: { code: 'VERSION_CONFLICT' } });
      if (violations(server).length)
        return route.fulfill({
          status: 409,
          json: { code: 'SCHEDULE_HAS_VIOLATIONS', violations: violations(server) },
        });
      Object.assign(schedule, {
        status: 'PUBLISHED',
        publishedVersion: schedule.version,
        publishedAt: new Date().toISOString(),
        hasUnpublishedChanges: false,
      });
      return route.fulfill({ json: detail(server) });
    }
    if (path === '/time-off-types')
      return route.fulfill({
        json: {
          items: [
            { code: 'ANNUAL', name: 'Annual leave', isPaid: true, isActive: true, builtIn: true },
            { code: 'SICK', name: 'Sick leave', isPaid: true, isActive: true, builtIn: true },
          ],
        },
      });
    if (path === '/time-off-requests' && method === 'GET') {
      const status = url.searchParams.get('status') ?? 'PENDING';
      return route.fulfill({
        json: {
          items: server.timeOff.filter((item) => status === 'ALL' || item.status === status),
        },
      });
    }
    const decision = /^\/time-off-requests\/([^/]+)\/(approve|reject)$/.exec(path);
    if (decision) {
      const item = server.timeOff.find((entry) => entry.id === decision[1])!;
      if (body.expectedVersion !== item.version)
        return route.fulfill({ status: 409, json: { code: 'VERSION_CONFLICT' } });
      Object.assign(item, {
        status: decision[2] === 'approve' ? 'APPROVED' : 'REJECTED',
        version: item.version + 1,
        decidedByName: 'Admin',
        decisionNote: body.note ?? null,
      });
      return route.fulfill({ json: item });
    }
    if (path === '/adherence')
      return route.fulfill({
        json: {
          items: [
            {
              userId: MALEE,
              userName: 'Malee Jaidee',
              siteId: SITE,
              siteName: 'HQ',
              dateLocal: '2027-01-05',
              scheduledSec: 32400,
              adherentSec: 26244,
              workedSec: 32400,
              adherencePct: 81,
              conformancePct: 100,
              exceptions: [
                {
                  startUtc: '2027-01-05T02:00:00Z',
                  endUtc: '2027-01-05T02:20:00Z',
                  expectedActivity: 'WORK',
                  actualState: null,
                },
              ],
            },
            {
              userId: ANAN,
              userName: 'Anan Thongdee',
              siteId: SITE,
              siteName: 'HQ',
              dateLocal: '2027-01-05',
              scheduledSec: 32400,
              adherentSec: 32400,
              workedSec: 32400,
              adherencePct: 100,
              conformancePct: 100,
              exceptions: [],
            },
          ],
        },
      });
    if (path === '/adherence-settings' && method === 'GET')
      return route.fulfill({
        json: {
          graceSec: 180,
          exceptionMinSec: 300,
          alertSec: 600,
          goodPct: 90,
          fairPct: 75,
          dailyTargetPct: 85,
          version: null,
          reasonMap: [],
        },
      });
    if (path === '/adherence-settings' && method === 'PUT')
      return route.fulfill({ json: { ...body, version: 1 } });
    return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
  });
}

async function evidence(page: Page, name: string) {
  const dir = process.env.WFM_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test('the Admin sets up a site, its labor rules and shift templates', async ({ page }) => {
  const server = seeded();
  await mock(page, server);
  await page.goto('/?view=wfm-setup&tenant=demo');
  await expect(page.getByRole('heading', { level: 1, name: th('wfm:setup.title') })).toBeVisible();
  await expect(page.getByText(th('wfm:setup.sites.empty'))).toBeVisible();

  // labor rules first, so the site can use them
  await page.getByRole('tab', { name: th('wfm:setup.rules.tab') }).click();
  await page.getByRole('button', { name: th('wfm:setup.rules.add') }).click();
  const rulesDialog = page.getByRole('dialog', { name: th('wfm:setup.rules.addTitle') });
  await rulesDialog.getByLabel(th('wfm:setup.rules.name')).fill('Thailand');
  await rulesDialog.getByLabel(th('wfm:setup.rules.field.maxHoursPerDay')).fill('8');
  await rulesDialog.getByLabel(th('wfm:setup.rules.field.minRestBetweenShiftsHours')).fill('11');
  await rulesDialog.getByRole('button', { name: th('wfm:save') }).click();
  await expect(rulesDialog).toBeHidden();
  expect(server.writes.at(-1)?.body).toEqual({
    name: 'Thailand',
    rules: { maxHoursPerDay: 8, minRestBetweenShiftsHours: 11 },
  });
  await expect(page.getByRole('row', { name: /Thailand/ })).toContainText(
    th('wfm:setup.rules.short.maxHoursPerDay', { value: 8 }),
  );

  await page.getByRole('tab', { name: th('wfm:setup.sites.tab') }).click();
  await page.getByRole('button', { name: th('wfm:setup.sites.add') }).click();
  const siteDialog = page.getByRole('dialog', { name: th('wfm:setup.sites.addTitle') });
  await siteDialog.getByLabel(th('wfm:setup.sites.name')).fill('HQ');
  await siteDialog.getByRole('button', { name: new RegExp(th('wfm:setup.sites.rules')) }).click();
  await page.getByRole('option', { name: 'Thailand' }).click();
  await siteDialog.getByRole('button', { name: th('wfm:save') }).click();
  await expect(siteDialog).toBeHidden();
  expect(server.writes.at(-1)?.body).toEqual({
    name: 'HQ',
    timezone: 'Asia/Bangkok',
    laborRuleSetId: RULES,
  });
  await expect(page.getByRole('row', { name: /HQ/ })).toContainText('Asia/Bangkok');

  // a name the server already has is shown under the name field and keeps what was typed
  await page.getByRole('button', { name: th('wfm:setup.sites.add') }).click();
  const again = page.getByRole('dialog', { name: th('wfm:setup.sites.addTitle') });
  await again.getByLabel(th('wfm:setup.sites.name')).fill('HQ');
  await again.getByRole('button', { name: th('wfm:save') }).click();
  await expect(again.getByText(th('wfm:errors.nameTaken'))).toBeVisible();
  await expect(again.getByLabel(th('wfm:setup.sites.name'))).toHaveValue('HQ');
  await again.getByRole('button', { name: th('wfm:cancel') }).click();

  await page.getByRole('tab', { name: th('wfm:setup.templates.tab') }).click();
  await page.getByRole('button', { name: th('wfm:setup.templates.add') }).click();
  const templateDialog = page.getByRole('dialog', { name: th('wfm:setup.templates.addTitle') });
  await templateDialog.getByLabel(th('wfm:setup.templates.code')).fill('N');
  await templateDialog.getByLabel(th('wfm:setup.templates.name'), { exact: true }).fill('Night');
  await templateDialog.getByLabel(th('wfm:setup.templates.start')).fill('22:00');
  await templateDialog.getByRole('button', { name: th('wfm:setup.templates.addSegment') }).click();
  await templateDialog.getByLabel(th('wfm:setup.templates.segmentStart')).fill('02:00');
  await templateDialog.getByLabel(th('wfm:setup.templates.segmentMinutes')).fill('60');
  await evidence(page, 'wfm-template-dialog');
  await templateDialog.getByRole('button', { name: th('wfm:save') }).click();
  await expect(templateDialog).toBeHidden();
  // a part after midnight is four hours into a 22:00 shift
  expect(server.writes.at(-1)?.body).toEqual({
    siteId: SITE,
    code: 'N',
    name: 'Night',
    startLocal: '22:00',
    durationMin: 540,
    segments: [{ activity: 'BREAK', offsetMin: 240, durationMin: 60 }],
  });
  await expect(page.getByRole('row').filter({ hasText: 'Night' })).toContainText('22:00–07:00 +1');
  await evidence(page, 'wfm-setup');
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(axe.violations).toEqual([]);
});

test('a planner who opens the setup by its address is told it is for admins', async ({ page }) => {
  await mock(page, seeded());
  // registered last, so it answers first: the sites stay readable, the rule sets do not
  await page.route('**/api/v1/wfm/labor-rule-sets', (route) =>
    route.fulfill({ status: 403, json: { statusCode: 403, message: 'Forbidden' } }),
  );
  await page.goto('/?view=wfm-setup&tenant=demo');
  await expect(page.getByRole('alert')).toHaveText(th('wfm:setup.forbidden'));
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.getByRole('button', { name: th('wfm:setup.sites.add') })).toHaveCount(0);
});

test('the Admin plans a week by hand, fixes the rule problem and publishes', async ({ page }) => {
  const server = seeded();
  server.ruleSets.push({
    id: RULES,
    version: 1,
    name: 'Thailand',
    rules: { minRestBetweenShiftsHours: 11 },
  });
  server.sites.push({
    id: SITE,
    version: 1,
    name: 'HQ',
    timezone: 'Asia/Bangkok',
    laborRuleSetId: RULES,
    isActive: true,
  });
  server.templates.push(
    {
      id: DAY,
      siteId: SITE,
      code: 'D1',
      name: 'Day',
      startLocal: '09:00',
      durationMin: 540,
      segments: [{ activity: 'LUNCH', offsetMin: 240, durationMin: 60 }],
      isActive: true,
      version: 1,
    },
    {
      id: NIGHT,
      siteId: SITE,
      code: 'N',
      name: 'Night',
      startLocal: '22:00',
      durationMin: 540,
      segments: [],
      isActive: true,
      version: 1,
    },
  );
  await mock(page, server);
  await page.goto('/?view=wfm-schedules&tenant=demo');
  await expect(page.getByText(th('wfm:schedules.empty'))).toBeVisible();

  await page.getByRole('button', { name: th('wfm:schedules.create') }).click();
  const dialog = page.getByRole('dialog', { name: th('wfm:schedules.createTitle') });
  await dialog.getByLabel(th('wfm:schedules.name')).fill('Week 1');
  await dialog.getByLabel(th('wfm:schedules.start')).fill('2027-01-04');
  await dialog.getByLabel(th('wfm:schedules.end')).fill('2027-01-10');
  await dialog.getByRole('button', { name: th('wfm:schedules.createSubmit') }).click();

  // the new schedule opens as a grid of people by days
  await expect(page.getByRole('heading', { level: 1, name: 'Week 1' })).toBeVisible();
  const grid = page.getByRole('grid');
  await expect(grid.getByRole('row')).toHaveCount(3);
  await expect(grid.getByRole('columnheader')).toHaveCount(8);
  const cell = (row: number, col: number) => grid.locator(`[data-cell="${row}:${col}"]`);

  // Malee: night on Monday by mouse, then day on Tuesday by keyboard
  await page.getByRole('button', { name: new RegExp(th('wfm:schedules.brush')) }).click();
  await page.getByRole('option', { name: /^N · / }).click();
  await cell(1, 0).click();
  await page.getByRole('button', { name: new RegExp(th('wfm:schedules.brush')) }).click();
  await page.getByRole('option', { name: /^D1 · / }).click();
  await cell(1, 0).focus();
  await page.keyboard.press('ArrowRight');
  await expect(cell(1, 1)).toBeFocused();
  await page.keyboard.press('Enter');
  await cell(0, 1).click();
  await expect(cell(1, 1)).toHaveText('D1');
  await expect(cell(1, 1)).toHaveAccessibleName(new RegExp(th('wfm:schedules.cellPending')));

  // publishing waits for the edits to be saved
  const publish = page.getByRole('button', { name: th('wfm:schedules.publish') });
  await expect(publish).toBeDisabled();
  await expect(page.getByText(th('wfm:schedules.publishBlockedPending'))).toBeVisible();
  await page.getByRole('button', { name: th('wfm:schedules.saveChanges', { count: 3 }) }).click();
  await expect(
    page.getByText(th('wfm:schedules.publishBlockedProblems', { count: 1 })),
  ).toBeVisible();
  await expect(publish).toBeDisabled();
  const problem = th('wfm:violation.MIN_REST_BETWEEN_SHIFTS', { actual: 2, limit: 11 });
  await expect(page.getByRole('complementary')).toContainText(problem);
  await expect(cell(1, 1)).toHaveAccessibleName(new RegExp(problem));
  await evidence(page, 'wfm-schedule-problem');

  // the problem list leads to the cell; Delete clears it
  await page.getByRole('button', { name: th('wfm:schedules.showCell') }).click();
  await expect(cell(1, 1)).toBeFocused();
  await page.keyboard.press('Delete');
  await page.getByRole('button', { name: th('wfm:schedules.saveChanges', { count: 1 }) }).click();
  await expect(page.getByText(th('wfm:schedules.noProblems'))).toBeVisible();
  await expect(page.getByText(th('wfm:schedules.publishReady'))).toBeVisible();

  await publish.click();
  const confirm = page.getByRole('alertdialog', {
    name: th('wfm:schedules.confirmTitle', { name: 'Week 1' }),
  });
  await expect(confirm).toContainText(
    th('wfm:schedules.confirmBody', { agents: 2, shifts: 2, version: 3 }),
  );
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
  await confirm.getByRole('button', { name: th('wfm:schedules.publishNow') }).click();
  await expect(page.getByText(th('wfm:schedules.status.published'))).toBeVisible();
  await expect(page.getByText(th('wfm:schedules.publishUpToDate'))).toBeVisible();
  expect(server.writes.at(-1)).toEqual({
    method: 'POST',
    path: `/schedules/${SCHEDULE}/publish`,
    body: { expectedVersion: 3 },
  });
  await evidence(page, 'wfm-schedule-published');
});

test('a Supervisor approves time off after seeing the published shift it covers; the grid shows it', async ({
  page,
}) => {
  const server = seeded();
  server.sites.push({
    id: SITE,
    version: 1,
    name: 'HQ',
    timezone: 'Asia/Bangkok',
    laborRuleSetId: null,
    isActive: true,
  });
  server.schedules.push({
    id: SCHEDULE,
    siteId: SITE,
    name: 'Week 1',
    periodStart: '2027-01-04',
    periodEnd: '2027-01-10',
    status: 'PUBLISHED',
    version: 2,
    publishedVersion: 2,
    publishedAt: '2027-01-01T00:00:00.000Z',
    hasUnpublishedChanges: false,
  });
  server.timeOff.push(
    {
      id: 'off-1',
      userId: MALEE,
      userName: 'Malee Jaidee',
      teamId: 'team-1',
      typeCode: 'ANNUAL',
      startDate: '2027-01-05',
      endDate: '2027-01-06',
      startLocal: null,
      endLocal: null,
      note: 'Family trip',
      status: 'PENDING',
      version: 1,
      createdAt: '2027-01-01T00:00:00.000Z',
      decidedAt: null,
      decidedByName: null,
      decisionNote: null,
      impact: {
        publishedShifts: [{ dateLocal: '2027-01-05', siteName: 'HQ', templateCode: 'D1' }],
        teamAlsoOff: 1,
      },
    },
    {
      id: 'off-2',
      userId: ANAN,
      userName: 'Anan Thongdee',
      teamId: 'team-1',
      typeCode: 'SICK',
      startDate: '2027-01-07',
      endDate: '2027-01-07',
      startLocal: '13:00',
      endLocal: '17:00',
      note: null,
      status: 'PENDING',
      version: 1,
      createdAt: '2027-01-01T00:00:00.000Z',
      decidedAt: null,
      decidedByName: null,
      decisionNote: null,
      impact: { publishedShifts: [], teamAlsoOff: 0 },
    },
  );
  await mock(page, server);
  await page.goto('/?view=wfm-time-off&tenant=demo');
  await expect(
    page.getByRole('heading', { level: 1, name: th('wfm:timeOff.title') }),
  ).toBeVisible();
  const malee = page.getByRole('row', { name: /Malee Jaidee/ });
  await expect(malee).toContainText(th('wfm:timeOff.impactShifts', { count: 1 }));
  await expect(malee).toContainText(th('wfm:timeOff.impactTeam', { count: 1 }));
  await expect(page.getByRole('row', { name: /Anan Thongdee/ })).toContainText(
    th('wfm:timeOff.impactNoShifts'),
  );

  await page
    .getByRole('button', {
      name: th('wfm:timeOff.approveItem', { name: 'Malee Jaidee' }),
      exact: true,
    })
    .click();
  const dialog = page.getByRole('dialog', {
    name: th('wfm:timeOff.approveTitle', { name: 'Malee Jaidee' }),
  });
  await expect(dialog).toContainText(th('wfm:timeOff.impactWarning', { count: 1 }));
  await dialog.getByLabel(th('wfm:timeOff.decisionNote')).fill('Enjoy');
  await evidence(page, 'wfm-time-off-approve');
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
  await dialog.getByRole('button', { name: th('wfm:timeOff.approve'), exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(server.writes.at(-1)).toEqual({
    method: 'POST',
    path: '/time-off-requests/off-1/approve',
    body: { expectedVersion: 1, note: 'Enjoy' },
  });
  // the pending list no longer has it
  await expect(page.getByRole('row', { name: /Malee Jaidee/ })).toHaveCount(0);

  // the planner opens the schedule: the two days show as off, and the shift left on one of them says so too
  server.assignments.push({
    userId: MALEE,
    dateLocal: '2027-01-05',
    templateId: DAY,
    templateCode: 'D1',
    startLocal: '09:00',
    durationMin: 540,
    segments: [],
  });
  await page.goto('/?view=wfm-schedules&tenant=demo');
  await page
    .getByRole('button', { name: th('wfm:schedules.openItem', { name: 'Week 1' }) })
    .click();
  const grid = page.getByRole('grid');
  await expect(grid.locator('[data-time-off]')).toHaveCount(2);
  await expect(grid.locator('[data-time-off]').first()).toHaveAccessibleName(
    new RegExp(th('wfm:schedules.cellTimeOff').replace(/[()]/g, '\\$&')),
  );
  await expect(grid.locator('[data-time-off]').first()).toHaveText(
    `D1${th('wfm:schedules.offMark')}`,
  );
  await evidence(page, 'wfm-grid-time-off');
});

test('adherence lists the person furthest off first and shows their stretches; settings save the reason map', async ({
  page,
}) => {
  const server = seeded();
  await mock(page, server);
  await page.goto('/?view=wfm-adherence&tenant=demo');
  await expect(
    page.getByRole('heading', { level: 1, name: th('wfm:adherence.title') }),
  ).toBeVisible();
  const people = page.getByRole('grid', { name: th('wfm:adherence.peopleTitle') });
  await expect(people.getByRole('row').nth(1)).toContainText('Malee Jaidee');
  await expect(people.getByRole('row').nth(1)).toContainText(
    th('wfm:adherence.pct', { value: 81 }),
  );
  await page
    .getByRole('button', {
      // the date is formatted by the browser: match the start of the name
      name: new RegExp(
        `^${th('wfm:adherence.openExceptions', { name: 'Malee Jaidee', date: '' }).trim()}`,
      ),
    })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(
    th('wfm:adherence.expectedActual', {
      expected: th('wfm:activity.WORK'),
      actual: th('wfm:adherence.state.NONE'),
    }),
  );
  await evidence(page, 'wfm-adherence');
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
  await page.keyboard.press('Escape');

  await page.goto('/?view=wfm-setup&tenant=demo');
  await page.getByRole('tab', { name: th('wfm:adherence.settings.tab') }).click();
  await page.getByLabel(th('wfm:adherence.settings.grace')).fill('2');
  await page.getByRole('button', { name: th('wfm:adherence.settings.addRow') }).click();
  await page.getByLabel(th('wfm:adherence.settings.reasonCode')).fill('coffee');
  await page.getByRole('button', { name: th('wfm:adherence.settings.save') }).click();
  // this harness has no toast region: wait for the request instead
  await expect.poll(() => server.writes.at(-1)?.path).toBe('/adherence-settings');
  expect(server.writes.at(-1)).toEqual({
    method: 'PUT',
    path: '/adherence-settings',
    body: {
      expectedVersion: null,
      graceSec: 120,
      exceptionMinSec: 300,
      alertSec: 600,
      goodPct: 90,
      fairPct: 75,
      dailyTargetPct: 85,
      reasonMap: [{ reasonCode: 'COFFEE', activityCode: 'BREAK' }],
    },
  });
});

test('#1222 the planner reads a forecast against what arrived; an unmeasured day is no data, not zero', async ({
  page,
}) => {
  const server = seeded();
  await mock(page, server);
  const started = addDays(new Date().toISOString().slice(0, 10), -5);
  const forecast = {
    id: SCHEDULE,
    groupId: SITE,
    name: 'Round 1',
    startDate: started,
    endDate: addDays(started, 6),
    channels: ['VOICE'],
    status: 'IN_USE',
    lastRunAt: null,
    version: 1,
  };
  const figures = {
    actual: 120,
    forecast: 100,
    wapePct: 25.5,
    actualAhtSec: 310,
    forecastAhtSec: 300,
  };
  await page.route('**/api/v1/wfm/planning-groups', (route) =>
    route.fulfill({
      json: { items: [{ id: SITE, name: 'Care', isActive: true, queueIds: [DAY] }] },
    }),
  );
  await page.route('**/api/v1/wfm/forecasts', (route) =>
    route.fulfill({ json: { items: [forecast] } }),
  );
  let failing = true;
  await page.route(`**/api/v1/wfm/forecasts/${SCHEDULE}/accuracy`, (route) =>
    failing
      ? route.fulfill({ status: 500, json: { statusCode: 500, message: 'x' } })
      : route.fulfill({
          json: {
            forecast,
            timezone: 'Asia/Bangkok',
            passedEnd: addDays(started, 1),
            channels: [
              {
                channel: 'VOICE',
                days: [
                  { dateLocal: started, measured: true, ...figures },
                  {
                    dateLocal: addDays(started, 1),
                    measured: false,
                    actual: 0,
                    forecast: 90,
                    wapePct: null,
                    actualAhtSec: null,
                    forecastAhtSec: 300,
                  },
                ],
                weeks: [{ startDate: started, measuredDays: 1, ...figures }],
                hours: [],
                total: { ...figures, measuredDays: 1, missingDays: 1 },
              },
            ],
          },
        }),
  );
  await page.goto('/?view=wfm-forecasts&tenant=demo');
  await page.getByRole('tab', { name: th('wfm:forecasts.report.tab') }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  failing = false;
  await page.getByRole('alert').getByRole('button').click();
  await expect(page.getByRole('alert')).toHaveCount(0);

  const days = page.getByRole('region', { name: th('wfm:forecasts.report.daysTitle') });
  await expect(days.getByRole('row').nth(1)).toContainText('25.5%');
  await expect(days.getByRole('row').nth(1)).toContainText('+20 (+20%)');
  await expect(days.getByRole('row').nth(2)).toContainText(th('wfm:forecasts.report.noData'));
  await expect(page.getByRole('img')).toHaveAccessibleName(/120.*100/);
  const axe = await new AxeBuilder({ page }).include('.wfm-report').analyze();
  expect(axe.violations).toEqual([]);
});

test('#1278 today keeps its last numbers when a refresh fails, and says what is short and who is away', async ({
  page,
}) => {
  const server = seeded();
  await mock(page, server);
  const midnight = Date.parse('2027-01-04T00:00:00+07:00');
  const iso = (index: number) => new Date(midnight + index * 900_000).toISOString();
  const now = 41; // 10:15
  const busy = (index: number) => index >= 32 && index < 72;
  const view = {
    group: { id: SITE, name: 'Care', timezone: 'Asia/Bangkok' },
    canPlan: true,
    dateLocal: '2027-01-04',
    serverTime: '2027-01-04T10:17:00+07:00',
    measuredThrough: '2027-01-04T10:15:00+07:00',
    forecasts: [{ id: SCHEDULE, name: 'January' }],
    channelsWithoutForecast: ['FACEBOOK'],
    channels: [
      {
        channel: 'VOICE',
        slTargetPct: 80,
        slThresholdSec: 20,
        actual: 120,
        forecastSoFar: 100,
        actualAhtSec: 310,
        forecastAhtSec: 300,
        actualSlPct: 72.5,
        forecastDay: 400,
        expectedDay: 480,
        intervals: Array.from({ length: 96 }, (_, index) => ({
          intervalStart: iso(index),
          forecast: busy(index) ? 10 : 0,
          forecastAhtSec: 300,
          actual: index < now ? (busy(index) ? 12 : 0) : null,
          actualAhtSec: null,
          reforecast: index < now ? null : busy(index) ? 12 : 0,
        })),
      },
    ],
    members: 6,
    withShift: 6,
    onFloorNow: 4,
    staffing: Array.from({ length: 96 }, (_, index) => {
      const required = busy(index) ? 5 : 0;
      const planned = busy(index) ? (index === 48 ? 2 : 6) : 0;
      const onFloor = index <= now ? (busy(index) ? 4 : 0) : null;
      return {
        intervalStart: iso(index),
        minuteLocal: index * 15,
        phase: index < now ? 'PAST' : index === now ? 'NOW' : 'AHEAD',
        requiredForecast: required,
        required,
        planned,
        onFloor,
        net: (onFloor ?? planned) - required,
        projectedSlPct: busy(index) ? 81 : null,
      };
    }),
    gaps: [
      {
        kind: 'SHORT',
        startUtc: iso(48),
        endUtc: iso(49),
        net: -3,
        netMax: -3,
        away: [
          {
            userId: MALEE,
            userName: 'Malee',
            activity: 'LUNCH',
            startUtc: iso(48),
            endUtc: iso(52),
          },
        ],
        awayElsewhere: 2,
      },
    ],
  };
  await page.route('**/api/v1/wfm/intraday/groups', (route) =>
    route.fulfill({ json: { items: [view.group] } }),
  );
  let failing = false;
  let reads = 0;
  await page.route('**/api/v1/wfm/intraday?groupId=*', (route) => {
    reads += 1;
    return failing
      ? route.fulfill({ status: 500, json: { statusCode: 500, message: 'x' } })
      : route.fulfill({ json: view });
  });
  await page.goto('/?view=wfm-intraday&tenant=demo');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(th('wfm:intraday.title'));
  const cards = page.getByRole('list', { name: th('wfm:intraday.card.title') });
  await expect(cards).toContainText('72.5%');
  await expect(cards).toContainText('480');
  const short = page.getByRole('region', { name: th('wfm:intraday.gap.shortTitle') });
  await expect(short).toContainText('12:00 – 12:15');
  await expect(short).toContainText('Malee');
  await expect(short).toContainText('2');
  await expect(page.getByRole('img')).toHaveCount(2);
  await expect(page.getByText(/Facebook/)).toBeVisible();

  // the numbers are also in a table, and the current interval is marked
  await page.locator('.wfm-intraday-table summary').click();
  await expect(page.locator('.wfm-intraday-table tr[aria-current]')).toContainText('10:15 – 10:30');
  const axe = await new AxeBuilder({ page }).include('.wfm-root').analyze();
  expect(axe.violations).toEqual([]);

  failing = true;
  const before = reads;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('alert')).toContainText('10:17');
  expect(reads).toBeGreaterThan(before);
  await expect(cards).toContainText('72.5%');
  failing = false;
  await page.getByRole('alert').getByRole('button').click();
  await expect(page.getByRole('alert')).toHaveCount(0);
});
