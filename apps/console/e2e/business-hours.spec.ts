/**
 * #1214 Business hours in the Console with a simulated API: an Admin sets the weekly hours and the closures a
 * schedule observes, a Supervisor reads them. What a schedule answers at a given moment, tenant isolation,
 * the limits and the audit trail are covered by the engine tests and the API integration tests.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
  MOCK_NOW,
  createBusinessHoursMock,
  sampleState,
  type MockState,
} from './support/business-hours-mock';
import { en, th } from './support/catalog';
import { homeNavigation } from './support/home-navigation';

test.use({ timezoneId: 'Asia/Bangkok', viewport: { width: 1440, height: 900 } });

const HEAD_OFFICE = 'สำนักงานใหญ่'; // allow-thai: the Thai-named schedule in the sample data
const HOLIDAYS = 'วันหยุดประจำปี'; // allow-thai: the Thai-named closure set in the sample data

async function open(page: Page, state: MockState = sampleState()) {
  const mock = createBusinessHoursMock(state);
  await page.clock.setFixedTime(new Date(MOCK_NOW));
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ json: homeNavigation([state.canEdit ? 'admin' : 'supervisor']) }),
  );
  await page.route('**/api/v1/business-hours**', async (route) => {
    const request = route.request();
    const answer = mock.handle(
      request.method(),
      new URL(request.url()).pathname,
      request.method() === 'GET' ? undefined : request.postDataJSON(),
    );
    await route.fulfill({ status: answer.status, json: answer.json });
  });
  await page.goto('/?view=business-hours&tenant=demo');
  return mock;
}

async function expectNoSeriousA11yViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
    .analyze();
  const blocking = results.violations.filter((violation) =>
    ['serious', 'critical'].includes(violation.impact ?? ''),
  );
  expect(blocking.map((violation) => `${violation.id}: ${violation.nodes[0]?.target}`)).toEqual([]);
}

test.describe('Thai', () => {
  test.use({ locale: 'th-TH' });

  test('an Admin adds a schedule with a split day and a closure set', async ({ page }) => {
    const mock = await open(page);
    await expect(
      page.getByRole('heading', { level: 1, name: th('businessHours:title') }),
    ).toBeVisible();

    // the list says what each schedule answers now and when that changes
    const list = page.getByRole('grid', { name: th('businessHours:schedules.list') });
    const headOffice = list.getByRole('row').filter({ hasText: HEAD_OFFICE });
    await expect(headOffice).toContainText(th('businessHours:schedules.open'));
    await expect(headOffice).toContainText('18:00');
    await expect(headOffice).toContainText(HOLIDAYS);
    await expect(headOffice).toContainText('Web chat entry');
    await expectNoSeriousA11yViolations(page);

    await page.getByRole('button', { name: th('businessHours:schedules.add') }).click();
    await expect(
      page.getByRole('heading', { level: 2, name: th('businessHours:schedules.addTitle') }),
    ).toBeFocused();
    await page.getByLabel(th('businessHours:schedules.nameLabel')).fill('Support line');

    // lunch break on Monday: the first window ends at noon, a second one runs in the afternoon
    const monday = th('businessHours:days.1');
    await page
      .getByLabel(th('businessHours:schedules.windowCloseOf', { day: monday, index: 1 }))
      .fill('12:00');
    await page
      .getByRole('button', { name: th('businessHours:schedules.addWindowOf', { day: monday }) })
      .click();
    const secondOpen = page.getByLabel(
      th('businessHours:schedules.windowOpenOf', { day: monday, index: 2 }),
    );
    await expect(secondOpen).toBeFocused();

    // a window that is still being typed stops the save and stays out of the summary
    const saveButton = page.getByRole('button', { name: th('businessHours:save'), exact: true });
    await saveButton.click();
    await expect(page.getByText(th('businessHours:fixFirst'))).toBeVisible();
    // the focus lands on the field to fix, and the field carries the reason
    await expect(secondOpen).toBeFocused();
    await expect(secondOpen).toHaveAccessibleDescription(
      th('businessHours:schedules.problems.timeRequired'),
    );
    // a second try lands there again instead of staying on the button
    await saveButton.click();
    await expect(secondOpen).toBeFocused();
    expect(mock.writes).toHaveLength(0);

    await secondOpen.fill('13:00');
    await page
      .getByLabel(th('businessHours:schedules.windowCloseOf', { day: monday, index: 2 }))
      .fill('18:00');
    await page
      .getByRole('button', { name: new RegExp(th('businessHours:schedules.closureSet')) })
      .click();
    await page.getByRole('option', { name: HOLIDAYS, exact: true }).click();
    await expectNoSeriousA11yViolations(page);

    await page.getByRole('button', { name: th('businessHours:save'), exact: true }).click();
    await expect(
      page.getByText(th('businessHours:schedules.saved', { name: 'Support line' })),
    ).toBeVisible();
    expect(mock.writes).toHaveLength(1);
    const body = mock.writes[0]!.body as Record<string, any>;
    expect(mock.writes[0]).toMatchObject({ method: 'POST', path: '' });
    expect(body).toMatchObject({
      name: 'Support line',
      timezone: 'Asia/Bangkok',
      status: 'ACTIVE',
      closureSetId: mock.state.closureSets.find((set) => set.name === HOLIDAYS)!.id,
    });
    expect(body.weekly.filter((window: { day: number }) => window.day === 1)).toEqual([
      { day: 1, open: '09:00', close: '12:00' },
      { day: 1, open: '13:00', close: '18:00' },
    ]);
    expect(body.weekly).toHaveLength(6);

    // back on the list, with the new row
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(list.getByRole('row').filter({ hasText: 'Support line' })).toBeVisible();
  });

  test('a name that is taken and a copy that is out of date keep the draft', async ({ page }) => {
    const mock = await open(page);
    await page
      .getByRole('button', { name: th('businessHours:schedules.editItem', { name: 'Night desk' }) })
      .click();
    const name = page.getByLabel(th('businessHours:schedules.nameLabel'));
    await name.fill(HEAD_OFFICE);
    const save = page.getByRole('button', { name: th('businessHours:save'), exact: true });
    await save.click();
    await expect(page.getByText(th('businessHours:errors.NAME_TAKEN')).first()).toBeVisible();
    await expect(name).toHaveValue(HEAD_OFFICE);
    await expect(name).toBeFocused();

    // someone else saves the same schedule first
    mock.state.schedules.find((item) => item.name === 'Night desk')!.updatedAt =
      '2026-12-14T02:59:00.000Z';
    await name.fill('Night desk 2');
    await save.click();
    await expect(page.getByText(th('businessHours:errors.REVISION_CONFLICT'))).toBeFocused();
    await expect(save).toBeHidden();
    await page.getByRole('button', { name: th('businessHours:loadLatest') }).click();
    await expect(
      page.getByRole('grid', { name: th('businessHours:schedules.list') }),
    ).toContainText('Night desk');
    // back where the editor was opened from
    await expect(
      page.getByRole('button', {
        name: th('businessHours:schedules.editItem', { name: 'Night desk' }),
      }),
    ).toBeFocused();
    expect(mock.state.schedules.map((item) => item.name)).not.toContain('Night desk 2');
  });

  test('a schedule in use cannot be deleted; one that is free asks first', async ({ page }) => {
    const mock = await open(page);
    await page
      .getByRole('button', {
        name: th('businessHours:schedules.deleteItem', { name: HEAD_OFFICE }),
      })
      .click();
    const blocked = page.getByRole('alertdialog', {
      name: th('businessHours:schedules.deleteBlockedTitle', { name: HEAD_OFFICE }),
    });
    await expect(blocked).toContainText(th('businessHours:schedules.deleteBlocked'));
    await expect(blocked).toContainText('Web chat entry');
    await expect(
      blocked.getByRole('button', { name: th('businessHours:delete'), exact: true }),
    ).toHaveCount(0);
    await blocked
      .getByRole('button', { name: th('businessHours:close') })
      .last()
      .click();
    await expect(
      page.getByRole('button', {
        name: th('businessHours:schedules.deleteItem', { name: HEAD_OFFICE }),
      }),
    ).toBeFocused();

    await page
      .getByRole('button', {
        name: th('businessHours:schedules.deleteItem', { name: 'Night desk' }),
      })
      .click();
    const dialog = page.getByRole('alertdialog', {
      name: th('businessHours:schedules.deleteTitle', { name: 'Night desk' }),
    });
    await expectNoSeriousA11yViolations(page);
    await dialog.getByRole('button', { name: th('businessHours:delete'), exact: true }).click();
    await expect(
      page.getByText(th('businessHours:schedules.deleted', { name: 'Night desk' })),
    ).toBeVisible();
    expect(mock.writes.at(-1)).toMatchObject({
      method: 'DELETE',
      body: { expectedUpdatedAt: '2026-12-02T03:00:00.000Z' },
    });
    await expect(
      page.getByRole('grid', { name: th('businessHours:schedules.list') }),
    ).not.toContainText('Night desk');
  });

  test('an Admin fills a closure set: one by hand, then the fixed-date Thai holidays', async ({
    page,
  }) => {
    const mock = await open(page);
    // the tabs follow the arrow keys
    await page.getByRole('tab', { name: th('businessHours:tabs.schedules') }).focus();
    await page.keyboard.press('ArrowRight');
    const sets = page.getByRole('grid', { name: th('businessHours:closures.list') });
    await expect(sets.getByRole('row').filter({ hasText: HOLIDAYS })).toContainText(
      th('businessHours:closures.count', { count: 3 }),
    );

    await page
      .getByRole('button', {
        name: th('businessHours:closures.editItem', { name: 'Branch closures' }),
      })
      .click();
    await page.getByRole('button', { name: th('businessHours:closures.addItem') }).click();
    const dialog = page.getByRole('dialog', { name: th('businessHours:closures.itemAddTitle') });
    const confirm = dialog.getByRole('button', { name: th('businessHours:closures.itemConfirm') });
    await confirm.click();
    await expect(
      dialog.getByText(th('businessHours:closures.problems.nameRequired')),
    ).toBeVisible();
    const itemName = dialog.getByLabel(th('businessHours:closures.itemName'));
    await expect(itemName).toBeFocused();

    // a half-day closure: the afternoon of 24 December, until midnight
    await itemName.fill('Stock count');
    await dialog.getByLabel(th('businessHours:closures.startDate')).fill('2026-12-24');
    await dialog.getByText(th('businessHours:closures.allDay'), { exact: true }).click();
    await expect(dialog.getByLabel(th('businessHours:closures.startTime'))).toHaveValue('12:00');
    await expectNoSeriousA11yViolations(page);
    // Enter in a field confirms, like the button
    await itemName.press('Enter');
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: th('businessHours:closures.thaiHolidays') }).click();
    await expect(
      page.getByText(th('businessHours:closures.thaiHolidaysAdded', { count: 13 })),
    ).toBeVisible();
    const items = page.getByRole('grid', { name: th('businessHours:closures.itemsList') });
    await expect(items.getByRole('row')).toHaveCount(15);
    await expect(items).toContainText(th('businessHours:closures.holidays.songkran'));
    // a second press has nothing left to add
    await page.getByRole('button', { name: th('businessHours:closures.thaiHolidays') }).click();
    await expect(page.getByText(th('businessHours:closures.thaiHolidaysNone'))).toBeVisible();
    await expectNoSeriousA11yViolations(page);
    // the list reads like a calendar, and taking a row out leaves the focus on a row of the list
    await expect(items.getByRole('row').nth(1)).toContainText(
      th('businessHours:closures.holidays.newYear'),
    );
    await page
      .getByRole('button', {
        name: th('businessHours:closures.removeItemOf', {
          name: th('businessHours:closures.holidays.fathersDay'),
        }),
      })
      .click();
    await expect(items.getByRole('row')).toHaveCount(14);
    await expect(items.locator(':focus')).toHaveCount(1);

    await page.getByRole('button', { name: th('businessHours:save'), exact: true }).click();
    await expect(
      page.getByText(th('businessHours:closures.saved', { name: 'Branch closures' })),
    ).toBeVisible();
    const write = mock.writes.at(-1)!;
    expect(write.method).toBe('PUT');
    const closures = (write.body as { closures: Record<string, unknown>[] }).closures;
    expect(closures).toHaveLength(13);
    expect(closures.find((item) => item.name === 'Stock count')).toEqual({
      name: 'Stock count',
      startDate: '2026-12-24',
      endDate: '2026-12-24',
      startTime: '12:00',
      endTime: '24:00',
      recursYearly: false,
    });
    expect(closures.find((item) => item.startDate === '2026-04-13')).toMatchObject({
      endDate: '2026-04-15',
      startTime: null,
      endTime: null,
      recursYearly: true,
    });

    // the set a schedule observes stays; the dialog says which schedule holds it
    await page
      .getByRole('button', { name: th('businessHours:closures.deleteItem', { name: HOLIDAYS }) })
      .click();
    const blocked = page.getByRole('alertdialog', {
      name: th('businessHours:closures.deleteBlockedTitle', { name: HOLIDAYS }),
    });
    await expect(blocked).toContainText(th('businessHours:closures.deleteBlocked'));
    await expect(blocked).toContainText(HEAD_OFFICE);
  });
});

test.describe('English', () => {
  test.use({ locale: 'en-GB' });

  test('a Supervisor reads schedules and closures but cannot change them', async ({ page }) => {
    const mock = await open(page, { ...sampleState(), canEdit: false });
    await expect(page.getByText(en('businessHours:readOnly'))).toBeVisible();
    await expect(page.getByRole('button', { name: en('businessHours:schedules.add') })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole('button', {
        name: en('businessHours:schedules.deleteItem', { name: HEAD_OFFICE }),
      }),
    ).toHaveCount(0);

    await page
      .getByRole('button', { name: en('businessHours:schedules.viewItem', { name: HEAD_OFFICE }) })
      .click();
    await expect(page.getByRole('heading', { level: 2, name: HEAD_OFFICE })).toBeFocused();
    await expect(page.getByLabel(en('businessHours:schedules.nameLabel'))).not.toBeEditable();
    // every value is a read-only field the keyboard reaches, not a greyed-out control
    await expect(page.getByLabel(en('businessHours:schedules.timezone'))).toHaveValue(
      'Asia/Bangkok',
    );
    await expect(page.getByLabel(en('businessHours:schedules.closureSet'))).toHaveValue(HOLIDAYS);
    await expect(page.getByLabel(en('businessHours:schedules.status'))).toHaveValue(
      en('businessHours:schedules.statusACTIVE'),
    );
    await expect(
      page.getByRole('button', { name: en('businessHours:save'), exact: true }),
    ).toHaveCount(0);
    await expect(page.getByText('Mon–Fri 09:00–18:00')).toBeVisible();
    await expectNoSeriousA11yViolations(page);
    await page
      .getByRole('button', { name: en('businessHours:back') })
      .last()
      .click();
    await expect(
      page.getByRole('button', {
        name: en('businessHours:schedules.viewItem', { name: HEAD_OFFICE }),
      }),
    ).toBeFocused();

    await page.getByRole('tab', { name: en('businessHours:tabs.closures') }).click();
    await page
      .getByRole('button', { name: en('businessHours:closures.viewItem', { name: HOLIDAYS }) })
      .click();
    await expect(
      page.getByRole('button', { name: en('businessHours:closures.addItem') }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('grid', { name: en('businessHours:closures.itemsList') }).getByRole('row'),
    ).toHaveCount(4);
    expect(mock.writes).toHaveLength(0);
  });

  test('empty lists, a system where flows are off, and a failed load each say what to do', async ({
    page,
  }) => {
    await open(page, { canEdit: true, schedules: [], closureSets: [] });
    await expect(page.getByText(en('businessHours:schedules.empty'))).toBeVisible();
    await expect(page.getByText(en('businessHours:schedules.emptyAction'))).toBeVisible();
    await page.getByRole('tab', { name: en('businessHours:tabs.closures') }).click();
    await expect(page.getByText(en('businessHours:closures.empty'))).toBeVisible();
    await expectNoSeriousA11yViolations(page);

    // the API is not there at all when flows are off: nothing to retry
    await page.unroute('**/api/v1/business-hours**');
    await page.route('**/api/v1/business-hours**', (route) =>
      route.fulfill({ status: 404, json: { message: 'Cannot GET /api/v1/business-hours' } }),
    );
    await page.reload();
    await expect(page.getByText(en('businessHours:errors.UNAVAILABLE'))).toBeVisible();
    await expect(page.getByRole('button', { name: en('businessHours:retry') })).toHaveCount(0);

    // a failure that may pass offers another try
    let fail = true;
    await page.unroute('**/api/v1/business-hours**');
    await page.route('**/api/v1/business-hours**', (route) =>
      fail
        ? route.fulfill({ status: 500, json: {} })
        : route.fulfill({
            json: createBusinessHoursMock(sampleState()).handle(
              'GET',
              '/api/v1/business-hours',
              undefined,
            ).json,
          }),
    );
    await page.reload();
    await expect(page.getByText(en('businessHours:errors.UNKNOWN'))).toBeVisible();
    fail = false;
    await page.getByRole('button', { name: en('businessHours:retry') }).click();
    await expect(
      page.getByRole('grid', { name: en('businessHours:schedules.list') }),
    ).toContainText('Night desk');
  });

  test('at the limit the add button is replaced by the reason', async ({ page }) => {
    await open(page, {
      ...sampleState(),
      limits: { schedules: 2, closureSets: 20, closuresPerSet: 200 },
    });
    await expect(page.getByText(en('businessHours:schedules.limit', { limit: 2 }))).toBeVisible();
    await expect(
      page.getByRole('button', { name: en('businessHours:schedules.add') }),
    ).toBeDisabled();
  });
});
