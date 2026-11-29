/**
 * #1086 preview campaigns in the Console with a simulated API: a Supervisor creates a campaign for their team,
 * adds customers found in Customer 360, starts it and sees where each customer stands. Permissions, holding,
 * Governance and calls are covered by the dialer and API integration tests. `OUTBOUND_EVIDENCE_DIR=<dir>` saves
 * screenshots for the PR.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { th } from './support/catalog';

test.use({ locale: 'th-TH', viewport: { width: 1440, height: 900 } });

type Json = Record<string, any>;

const TEAM = '11111111-1111-4111-8111-111111111111';
const QUEUE = '22222222-2222-4222-8222-222222222222';
const CAMPAIGN = '33333333-3333-4333-8333-333333333333';
const ANAN = '44444444-4444-4444-8444-444444444444';
const MALEE = '55555555-5555-4555-8555-555555555555';

const empty = () => ({
  READY: 0,
  HELD: 0,
  DIALING: 0,
  CONNECTED: 0,
  DONE: 0,
  EXHAUSTED: 0,
  SUPPRESSED: 0,
});

interface Server {
  campaigns: Json[];
  records: Json[];
  writes: { method: string; path: string; body: Json }[];
}

async function mock(page: Page, server: Server) {
  await page.route('**/api/v1/outbound/preview-campaigns**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1/outbound/preview-campaigns', '');
    const method = request.method();
    const body = (method === 'GET' ? {} : request.postDataJSON()) as Json;
    if (method !== 'GET') server.writes.push({ method, path, body });
    const campaign = server.campaigns[0];
    const counts = () => {
      const result = empty() as Json;
      for (const record of server.records) result[record.status] += 1;
      return result;
    };

    if (path === '/options')
      return route.fulfill({
        json: {
          role: 'SUPERVISOR',
          teams: [{ id: TEAM, name: 'Care', queues: [{ id: QUEUE, name: 'Care voice' }] }],
          purposes: ['SERVICE', 'COLLECTION', 'MARKETING'],
          limits: { addMax: 500, nameMax: 80 },
        },
      });
    if (path === '' && method === 'GET')
      return route.fulfill({
        json: { items: server.campaigns.map((item) => ({ ...item, counts: counts() })) },
      });
    if (path === '' && method === 'POST') {
      const created = {
        id: CAMPAIGN,
        ownerTeamId: body.ownerTeamId,
        status: 'DRAFT',
        version: 1,
        ...body,
      };
      server.campaigns.push(created);
      return route.fulfill({ status: 201, json: { ...created, counts: counts() } });
    }
    if (path === `/${CAMPAIGN}/contacts`) {
      for (const contactId of body.contactIds)
        server.records.push({
          id: `rec-${contactId}`,
          campaignId: CAMPAIGN,
          contactId,
          status: 'READY',
          attempts: 0,
          nextAttemptAt: null,
          heldByUserId: null,
          lastReasonCode: null,
          lastDisposition: null,
          version: 1,
          contactName: contactId === ANAN ? 'Anan Thongdee' : null,
          customerVisible: contactId === ANAN,
        });
      return route.fulfill({ json: { added: body.contactIds.length, alreadyIn: 0 } });
    }
    if (path === `/${CAMPAIGN}/status`) {
      if (body.expectedVersion !== campaign!.version)
        return route.fulfill({ status: 409, json: { code: 'VERSION_CONFLICT' } });
      Object.assign(campaign!, { status: body.status, version: campaign!.version + 1 });
      return route.fulfill({ json: { ...campaign, counts: counts() } });
    }
    if (path === `/${CAMPAIGN}/records`) {
      const status = url.searchParams.get('status');
      return route.fulfill({
        json: { items: server.records.filter((item) => !status || item.status === status) },
      });
    }
    return route.fulfill({ status: 404, json: { code: 'CAMPAIGN_NOT_FOUND' } });
  });
  await page.route('**/api/v1/customer-360/contacts/search', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            contactId: ANAN,
            displayName: 'Anan Thongdee',
            company: 'Thong Co.',
            vip: false,
            identity: 'ACTIVE',
            reviewRequired: false,
          },
          {
            contactId: MALEE,
            displayName: 'Malee Jaidee',
            company: null,
            vip: false,
            identity: 'ACTIVE',
            reviewRequired: false,
          },
        ],
        nextCursor: null,
        scope: { state: 'COMPLETE' },
      },
    }),
  );
}

async function evidence(page: Page, name: string) {
  const dir = process.env.OUTBOUND_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test('a Supervisor creates a campaign, adds customers from Customer 360 and starts it', async ({
  page,
}) => {
  const server: Server = { campaigns: [], records: [], writes: [] };
  await mock(page, server);
  await page.goto('/?view=outbound-preview&tenant=demo');
  await expect(page.getByRole('heading', { level: 1, name: th('outbound:title') })).toBeVisible();
  await expect(page.getByText(th('outbound:empty'))).toBeVisible();

  await page.getByRole('button', { name: th('outbound:create') }).click();
  const form = page.getByRole('dialog', { name: th('outbound:form.createTitle') });
  // a Supervisor has only their own team, already chosen
  await expect(form.getByRole('button', { name: new RegExp(th('outbound:team')) })).toBeDisabled();
  // nothing filled yet: the form says what to fix and sends nothing
  await form.getByRole('button', { name: th('outbound:form.create') }).click();
  await expect(form.getByText(th('outbound:form.nameError', { max: 80 }))).toBeVisible();
  await expect(form.getByText(th('outbound:form.queueError'))).toBeVisible();
  expect(server.writes).toHaveLength(0);
  await expect(form.getByLabel(th('outbound:form.name'))).toBeFocused();

  await form.getByLabel(th('outbound:form.name')).fill('Overdue December');
  // fixing a field clears its message at once
  await expect(form.getByText(th('outbound:form.nameError', { max: 80 }))).toHaveCount(0);
  await form.getByRole('button', { name: new RegExp(th('outbound:queue')) }).click();
  await page.getByRole('option', { name: 'Care voice' }).click();
  await form.getByRole('button', { name: new RegExp(th('outbound:purposeLabel')) }).click();
  await page.getByRole('option', { name: th('outbound:purpose.COLLECTION') }).click();
  await form.getByText(th('outbound:day.6')).click();
  await evidence(page, 'outbound-form');
  const axeForm = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
  expect(axeForm.violations).toEqual([]);
  await form.getByRole('button', { name: th('outbound:form.create') }).click();
  await expect(form).toBeHidden();
  expect(server.writes[0]).toMatchObject({
    method: 'POST',
    path: '',
    body: {
      name: 'Overdue December',
      ownerTeamId: TEAM,
      queueId: QUEUE,
      purpose: 'COLLECTION',
      windowDays: [1, 2, 3, 4, 5, 6],
      windowFrom: '09:00',
      windowTo: '18:00',
      timezone: 'Asia/Bangkok',
      maxAttempts: 3,
      minGapMinutes: 60,
    },
  });

  // the new campaign opens: no customers yet
  await expect(page.getByRole('heading', { level: 1, name: 'Overdue December' })).toBeVisible();
  await expect(page.getByText(th('outbound:records.empty'))).toBeVisible();

  await page.getByRole('button', { name: th('outbound:add.open') }).click();
  const add = page.getByRole('dialog', {
    name: th('outbound:add.title', { name: 'Overdue December' }),
  });
  await add.getByLabel(th('outbound:add.search')).fill('a');
  await add.getByRole('button', { name: th('outbound:add.searchButton'), exact: true }).click();
  await add.getByText('Anan Thongdee').click();
  await add.getByText('Malee Jaidee').click();
  await expect(add.getByText(th('outbound:add.picked', { count: 2 }))).toBeVisible();
  await add.getByRole('button', { name: th('outbound:add.confirm', { count: 2 }) }).click();
  await expect(add).toBeHidden();
  expect(server.writes.at(-1)).toEqual({
    method: 'POST',
    path: `/${CAMPAIGN}/contacts`,
    body: { contactIds: [ANAN, MALEE] },
  });

  const table = page.getByRole('grid', { name: th('outbound:records.title') });
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(table).toContainText('Anan Thongdee');
  // a customer the team may not see is listed without a name
  await expect(table).toContainText(th('outbound:records.hidden'));

  await page.getByRole('button', { name: th('outbound:move.RUNNING') }).click();
  await expect.poll(() => server.campaigns[0]!.status).toBe('RUNNING');
  // the status buttons are replaced: focus goes to the campaign heading, not the page
  await expect(page.getByRole('heading', { level: 1, name: 'Overdue December' })).toBeFocused();
  await expect(page.getByRole('button', { name: th('outbound:move.PAUSED') })).toBeVisible();
  // a running campaign can no longer be edited
  await expect(page.getByRole('button', { name: th('outbound:edit') })).toHaveCount(0);
  await evidence(page, 'outbound-detail');
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(axe.violations).toEqual([]);

  await page.getByRole('button', { name: th('outbound:back') }).click();
  const list = page.getByRole('grid', { name: th('outbound:list') });
  await expect(list).toContainText('Overdue December');
  await expect(list).toContainText(th('outbound:status.RUNNING'));
  await expect(list).toContainText(th('outbound:progressValue', { finished: 0, total: 2 }));
  // back on the list, focus returns to the campaign just left
  const openButton = page.getByRole('button', {
    name: th('outbound:openItem', { name: 'Overdue December' }),
  });
  await expect(openButton).toBeFocused();

  // finishing cannot be undone: it asks first, and keeping the campaign sends nothing
  await openButton.click();
  await page.getByRole('button', { name: th('outbound:move.COMPLETED') }).click();
  const finish = page.getByRole('alertdialog', {
    name: th('outbound:finish.title', { name: 'Overdue December' }),
  });
  await expect(finish).toContainText(th('outbound:finish.what', { waiting: 2 }));
  await finish.getByRole('button', { name: th('outbound:finish.keep') }).click();
  expect(server.campaigns[0]!.status).toBe('RUNNING');
  await page.getByRole('button', { name: th('outbound:move.COMPLETED') }).click();
  await finish.getByRole('button', { name: th('outbound:finish.confirm') }).click();
  await expect.poll(() => server.campaigns[0]!.status).toBe('COMPLETED');
  await expect(page.getByRole('button', { name: th('outbound:add.open') })).toHaveCount(0);
});
