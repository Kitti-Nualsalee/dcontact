/**
 * AM3 Dispositions in the Console with a simulated API: an Admin adds results, builds a set and binds it to a
 * queue; a Supervisor reads. Which dispositions an Agent is offered at wrap-up, tenant isolation and the audit
 * trail are covered by the API integration tests.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
  IDS,
  createDispositionsMock,
  sampleState,
  type MockState,
} from './support/dispositions-mock';
import { en, th } from './support/catalog';
import { homeNavigation } from './support/home-navigation';

test.use({ viewport: { width: 1440, height: 900 } });

const REFUNDED_TH = 'คืนเงินแล้ว'; // allow-thai: Thai name typed into the form

async function open(page: Page, state: MockState = sampleState()) {
  const mock = createDispositionsMock(state);
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ json: homeNavigation([state.canEdit ? 'admin' : 'supervisor']) }),
  );
  await page.route('**/api/v1/dispositions**', async (route) => {
    const request = route.request();
    const answer = mock.handle(
      request.method(),
      new URL(request.url()).pathname,
      request.method() === 'GET' || request.method() === 'DELETE' || !request.postData()
        ? undefined
        : request.postDataJSON(),
    );
    await route.fulfill({ status: answer.status, json: answer.json });
  });
  await page.goto('/?view=dispositions&tenant=demo');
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

test.describe('English', () => {
  test.use({ locale: 'en-GB' });

  test('an Admin adds a category and disposition, builds a set and binds it to a queue', async ({
    page,
  }) => {
    const mock = await open(page);
    await expect(
      page.getByRole('heading', { level: 1, name: en('dispositions:title') }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page);

    // 1. a disposition in a new category
    await page.getByRole('button', { name: en('dispositions:items.add') }).click();
    await page.getByRole('button', { name: en('dispositions:save'), exact: true }).click();
    // the code is the first field to fix, and says why
    await expect(page.getByLabel(en('dispositions:items.codeLabel'))).toBeFocused();
    await expect(page.getByLabel(en('dispositions:items.codeLabel'))).toHaveAccessibleDescription(
      new RegExp(en('dispositions:items.problems.codeRequired')),
    );
    expect(mock.writes).toHaveLength(0);
    await page.getByLabel(en('dispositions:items.codeLabel')).fill('refunded');
    await page.getByLabel(en('dispositions:items.nameThLabel')).fill(REFUNDED_TH);
    await page.getByLabel(en('dispositions:items.nameEnLabel')).fill('Refunded');
    await page.getByLabel(en('dispositions:items.categoryLabel')).fill('Billing');
    await page.getByRole('button', { name: en('dispositions:save'), exact: true }).click();
    await expect(
      page.getByText(en('dispositions:items.saved', { name: 'Refunded' })),
    ).toBeVisible();
    expect(mock.writes[0]).toMatchObject({
      method: 'POST',
      path: '',
      body: {
        code: 'REFUNDED',
        nameEn: 'Refunded',
        category: 'Billing',
        outcomeKind: 'CUSTOMER_ASSISTED',
      },
    });
    const list = page.getByRole('grid', { name: en('dispositions:items.list') });
    const refunded = list.getByRole('row').filter({ hasText: 'REFUNDED' });
    await expect(refunded).toContainText('Billing');
    await expect(refunded).toContainText(en('dispositions:outcomeKind.CUSTOMER_ASSISTED'));

    // a code that is taken stays on the form
    await page.getByRole('button', { name: en('dispositions:items.add') }).click();
    await page.getByLabel(en('dispositions:items.codeLabel')).fill('REFUNDED');
    await page.getByLabel(en('dispositions:items.nameThLabel')).fill(REFUNDED_TH);
    await page.getByLabel(en('dispositions:items.nameEnLabel')).fill('Again');
    await page.getByRole('button', { name: en('dispositions:save'), exact: true }).click();
    await expect(page.getByLabel(en('dispositions:items.codeLabel'))).toBeFocused();
    await expect(page.getByLabel(en('dispositions:items.codeLabel'))).toHaveAccessibleDescription(
      new RegExp(en('dispositions:errors.CODE_TAKEN')),
    );
    // leaving a form with typed values asks first
    await page.getByRole('button', { name: en('dispositions:cancel') }).click();
    await page.getByRole('button', { name: en('dispositions:discardAction') }).click();

    // 2. a set with the new disposition first
    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await page.getByRole('button', { name: en('dispositions:sets.add') }).click();
    await expect(
      page.getByRole('heading', { level: 2, name: en('dispositions:sets.addTitle') }),
    ).toBeFocused();
    await page.getByRole('button', { name: en('dispositions:save'), exact: true }).click();
    await expect(page.getByText(en('dispositions:fixFirst'))).toBeVisible();
    await page.getByLabel(en('dispositions:sets.nameLabel')).fill('Billing set');
    const add = async (label: string) => {
      await page
        .getByRole('button', { name: new RegExp(en('dispositions:sets.addItemLabel')) })
        .click();
      await page.getByRole('option', { name: label, exact: true }).click();
      await page
        .getByRole('button', { name: en('dispositions:sets.addItem'), exact: true })
        .click();
    };
    await add('Customer assisted');
    await add('Billing › Refunded');
    const items = page.getByRole('list', { name: en('dispositions:sets.itemsTitle') });
    await expect(items.getByRole('listitem')).toHaveCount(2);
    await page
      .getByRole('button', {
        name: en('dispositions:sets.moveUp', { name: 'Billing › Refunded' }),
      })
      .click();
    await expect(items.getByRole('listitem').first()).toContainText('Billing › Refunded');
    // a disabled disposition is not offered to add
    await page
      .getByRole('button', { name: new RegExp(en('dispositions:sets.addItemLabel')) })
      .click();
    await expect(page.getByRole('option', { name: /Old promotion/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expectNoSeriousA11yViolations(page);
    await page.getByRole('button', { name: en('dispositions:save'), exact: true }).click();
    await expect(
      page.getByText(en('dispositions:sets.saved', { name: 'Billing set' })),
    ).toBeVisible();
    // the new set's row takes the focus once it is listed
    await expect(
      page.getByRole('button', { name: en('dispositions:sets.editItem', { name: 'Billing set' }) }),
    ).toBeFocused();
    const created = mock.state.sets.find((set) => set.name === 'Billing set')!;
    expect(created.items).toEqual([
      mock.state.dispositions.find((item) => item.code === 'REFUNDED')!.id,
      IDS.resolved,
    ]);

    // 3. bind it to the Support queue: not required, with a default from the set
    await page.getByRole('tab', { name: en('dispositions:tabs.queues') }).click();
    const support = page
      .getByRole('grid', { name: en('dispositions:queues.list') })
      .getByRole('row')
      .filter({ hasText: 'Support' });
    await support
      .getByRole('button', {
        name: new RegExp(en('dispositions:queues.setOf', { name: 'Support' })),
      })
      .click();
    await page.getByRole('option', { name: 'Billing set', exact: true }).click();
    // clearing the default of a queue that is not required stops the save and lands on the select
    await support
      .getByRole('button', {
        name: new RegExp(en('dispositions:queues.defaultOf', { name: 'Support' })),
      })
      .click();
    await page
      .getByRole('option', { name: en('dispositions:queues.defaultPlaceholder'), exact: true })
      .click();
    await support
      .getByRole('button', { name: en('dispositions:queues.saveOf', { name: 'Support' }) })
      .click();
    await expect(
      support.getByText(en('dispositions:queues.problems.defaultRequired')),
    ).toBeVisible();
    await expect(
      support.getByRole('button', {
        name: new RegExp(en('dispositions:queues.defaultOf', { name: 'Support' })),
      }),
    ).toBeFocused();
    await support
      .getByRole('button', {
        name: new RegExp(en('dispositions:queues.defaultOf', { name: 'Support' })),
      })
      .click();
    await page.getByRole('option', { name: 'Billing › Refunded', exact: true }).click();
    await support
      .getByRole('button', { name: en('dispositions:queues.saveOf', { name: 'Support' }) })
      .click();
    await expect(
      page.getByText(en('dispositions:queues.saved', { name: 'Support' })),
    ).toBeVisible();
    // the Save button turns off with the saved draft, so the focus continues on the row's first control
    await expect(
      support.getByRole('button', {
        name: new RegExp(en('dispositions:queues.setOf', { name: 'Support' })),
      }),
    ).toBeFocused();
    expect(mock.state.queues.find((queue) => queue.queueId === IDS.support)).toMatchObject({
      setId: created.id,
      required: false,
      defaultDispositionId: created.items[0],
    });
    const lastWrite = mock.writes.at(-1)!;
    expect(lastWrite).toMatchObject({
      method: 'PUT',
      path: `/queues/${IDS.support}`,
      body: { expectedUpdatedAt: '2026-12-14T03:00:00.000Z' },
    });

    // the set now says where it is used
    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await expect(
      page
        .getByRole('grid', { name: en('dispositions:sets.list') })
        .getByRole('row')
        .filter({ hasText: 'Billing set' }),
    ).toContainText('Support');
  });

  test('only the selected tab shows its panel', async ({ page }) => {
    await open(page);
    const tabs = [
      ['items', page.locator('.dp-panel').nth(0)],
      ['sets', page.locator('.dp-panel').nth(1)],
      ['queues', page.locator('.dp-panel').nth(2)],
    ] as const;
    for (const [selected] of tabs) {
      await page.getByRole('tab', { name: en(`dispositions:tabs.${selected}`) }).click();
      for (const [key, panel] of tabs)
        await (key === selected ? expect(panel).toBeVisible() : expect(panel).toBeHidden());
    }
  });

  test('disabling a disposition that is a queue default names the queue', async ({ page }) => {
    const mock = await open(page);
    await page
      .getByRole('button', {
        name: en('dispositions:items.disableItem', { name: 'Customer assisted' }),
      })
      .click();
    const alert = page.getByRole('alert').filter({
      hasText: en('dispositions:errors.DISPOSITION_IS_DEFAULT', { name: 'Customer assisted' }),
    });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Support');
    // nothing changed: the disposition is still enabled
    expect(mock.state.dispositions.find((item) => item.id === IDS.resolved)!.enabled).toBe(true);

    // a disposition nobody uses as a default can be disabled, and back
    await page
      .getByRole('button', {
        name: en('dispositions:items.disableItem', { name: 'Follow-up required' }),
      })
      .click();
    await expect(
      page.getByText(en('dispositions:items.disabled', { name: 'Follow-up required' })),
    ).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: en('dispositions:items.enableItem', { name: 'Follow-up required' }),
      }),
    ).toBeFocused();
  });

  test('a set with no enabled disposition lands on the add control with its own message', async ({
    page,
  }) => {
    const mock = await open(page);
    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await page
      .getByRole('button', { name: en('dispositions:sets.editItem', { name: 'Sales results' }) })
      .click();
    // only the disabled disposition is left in the set
    await page
      .getByRole('button', {
        name: en('dispositions:sets.removeItem', { name: 'Customer assisted' }),
      })
      .click();
    await page.getByRole('button', { name: en('dispositions:save'), exact: true }).click();
    await expect(page.getByText(en('dispositions:sets.problems.noEnabled'))).toBeVisible();
    await expect(
      page.getByText(en('dispositions:errors.SET_WOULD_BE_EMPTY', { name: '' })),
    ).toHaveCount(0);
    await expect(page.locator('#dp-add-select')).toBeFocused();
    expect(mock.writes.at(-1)).toMatchObject({ method: 'PUT', path: `/sets/${IDS.sales}` });
  });

  test('a draft survives a look at another tab, and leaving asks in a dialog', async ({ page }) => {
    await open(page);
    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await page.getByRole('button', { name: en('dispositions:sets.add') }).click();
    await page.getByLabel(en('dispositions:sets.nameLabel')).fill('Draft set');
    await page.getByRole('tab', { name: en('dispositions:tabs.queues') }).click();
    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await expect(page.getByLabel(en('dispositions:sets.nameLabel'))).toHaveValue('Draft set');
    await page.getByRole('button', { name: en('dispositions:back') }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(en('dispositions:discard'));
    await dialog.getByRole('button', { name: en('dispositions:keepEditing') }).click();
    await expect(page.getByLabel(en('dispositions:sets.nameLabel'))).toHaveValue('Draft set');
    await page.getByRole('button', { name: en('dispositions:back') }).click();
    await page.getByRole('button', { name: en('dispositions:discardAction') }).click();
    await expect(page.getByRole('button', { name: en('dispositions:sets.add') })).toBeFocused();
  });

  test('disabling the only enabled disposition of a set names the set', async ({ page }) => {
    const state = sampleState();
    // no queue default blocks it, so the set check is what answers
    state.queues[0]!.required = true;
    state.queues[0]!.defaultDispositionId = null;
    const mock = await open(page, state);
    await page
      .getByRole('button', {
        name: en('dispositions:items.disableItem', { name: 'Customer assisted' }),
      })
      .click();
    const alert = page.getByRole('alert').filter({
      hasText: en('dispositions:errors.SET_WOULD_BE_EMPTY', { name: 'Customer assisted' }),
    });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Sales results');
    expect(mock.state.dispositions.find((item) => item.id === IDS.resolved)!.enabled).toBe(true);
  });

  test('a set that queues use cannot be deleted, and a set nobody uses can', async ({ page }) => {
    const mock = await open(page);
    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await page
      .getByRole('button', { name: en('dispositions:sets.deleteItem', { name: 'Sales results' }) })
      .click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(en('dispositions:sets.deleteBlocked'));
    await expect(dialog).toContainText('Sales line');
    await dialog
      .getByRole('button', { name: en('dispositions:close'), exact: true })
      .first()
      .click();

    // the default set has no delete or make-default button
    await expect(
      page.getByRole('button', { name: en('dispositions:sets.deleteItem', { name: 'Standard' }) }),
    ).toHaveCount(0);

    // making another set the default needs the old default's items to cover the queues that use it
    await page
      .getByRole('button', {
        name: en('dispositions:sets.makeDefaultItem', { name: 'Sales results' }),
      })
      .click();
    await expect(
      page.getByText(en('dispositions:sets.nowDefault', { name: 'Sales results' })),
    ).toBeVisible();
    expect(mock.state.sets.find((set) => set.id === IDS.sales)!.isDefault).toBe(true);
  });

  test('a copy that is out of date asks to load the latest', async ({ page }) => {
    const mock = await open(page);
    await page.getByRole('tab', { name: en('dispositions:tabs.queues') }).click();
    const sales = page
      .getByRole('grid', { name: en('dispositions:queues.list') })
      .getByRole('row')
      .filter({ hasText: 'Sales line' });
    await sales.getByText(en('dispositions:queues.requiredToggle')).click();
    // someone else saves the queue first
    mock.state.queues.find((queue) => queue.queueId === IDS.salesLine)!.updatedAt =
      '2026-12-15T00:00:00.000Z';
    await sales
      .getByRole('button', {
        name: new RegExp(en('dispositions:queues.defaultOf', { name: 'Sales line' })),
      })
      .click();
    await page.getByRole('option', { name: 'Customer assisted', exact: true }).click();
    await sales
      .getByRole('button', { name: en('dispositions:queues.saveOf', { name: 'Sales line' }) })
      .click();
    // the message says why, and loading the latest brings the row back in line with the saved queue
    await expect(sales.getByText(en('dispositions:errors.STALE'))).toBeVisible();
    await sales.getByRole('button', { name: en('dispositions:loadLatest') }).click();
    await expect(sales.getByText(en('dispositions:errors.STALE'))).toHaveCount(0);
    await expect(sales.getByRole('switch')).toBeChecked();
    expect(mock.writes.at(-1)).toMatchObject({ method: 'PUT' });
  });

  test('a Supervisor reads everything but cannot change anything', async ({ page }) => {
    const mock = await open(page, { ...sampleState(), canEdit: false });
    await expect(page.getByText(en('dispositions:readOnly'))).toBeVisible();
    await expect(page.getByRole('button', { name: en('dispositions:items.add') })).toHaveCount(0);
    await expect(
      page.getByRole('button', {
        name: en('dispositions:items.disableItem', { name: 'Customer assisted' }),
      }),
    ).toHaveCount(0);
    await page
      .getByRole('button', {
        name: en('dispositions:items.viewItem', { name: 'Customer assisted' }),
      })
      .click();
    await expect(page.getByLabel(en('dispositions:items.nameEnLabel'))).not.toBeEditable();
    await expect(
      page.getByRole('button', { name: en('dispositions:save'), exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole('button', { name: en('dispositions:close'), exact: true })
      .first()
      .click();

    await page.getByRole('tab', { name: en('dispositions:tabs.sets') }).click();
    await expect(page.getByRole('button', { name: en('dispositions:sets.add') })).toHaveCount(0);
    await page.getByRole('tab', { name: en('dispositions:tabs.queues') }).click();
    const support = page
      .getByRole('grid', { name: en('dispositions:queues.list') })
      .getByRole('row')
      .filter({ hasText: 'Support' });
    await expect(support).toContainText(en('dispositions:queues.requiredNo'));
    await expect(support).toContainText('Customer assisted');
    await expect(
      page.getByRole('button', { name: en('dispositions:save'), exact: true }),
    ).toHaveCount(0);
    await expectNoSeriousA11yViolations(page);
    expect(mock.writes).toHaveLength(0);
  });
});

test.describe('Thai', () => {
  test.use({ locale: 'th-TH' });

  test('the page and the outcome kinds read in Thai', async ({ page }) => {
    await open(page);
    await expect(
      page.getByRole('heading', { level: 1, name: th('dispositions:title') }),
    ).toBeVisible();
    const list = page.getByRole('grid', { name: th('dispositions:items.list') });
    await expect(list).toContainText(th('dispositions:outcomeKind.CUSTOMER_ASSISTED'));
    await expect(list).toContainText(th('dispositions:outcomeKind.FOLLOW_UP_REQUIRED'));
    await expect(list).toContainText(th('dispositions:items.statusDisabled'));
    await expectNoSeriousA11yViolations(page);
  });
});
