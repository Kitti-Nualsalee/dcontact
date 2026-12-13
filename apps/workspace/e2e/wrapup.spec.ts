import { expect, test } from '@playwright/test';
import { th } from './catalog';
import { thRegExp } from './locale-match';

// a deployment without dispositions (flag off): the two fixed outcomes
test.beforeEach(async ({ page }) => {
  await page.route('**/interactions/*/dispositions', (route) =>
    route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }),
  );
});

for (const outcome of ['success', 'unknown'] as const) {
  test(`V1 ${outcome}: shows the committed result even when the snapshot after saving cannot be read`, async ({
    page,
  }) => {
    let saved = false;
    let submitted: Record<string, unknown> | undefined;
    const attempts: Record<string, unknown>[] = [];
    const interactionId = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
    await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
      route.fulfill({
        status: saved ? 503 : 200,
        contentType: 'application/json',
        body: JSON.stringify({
          capabilities: { voiceWrapupV1: 1 },
          agent: { id: 'agent', displayName: 'Agent', extension: '1000', state: 'ACW' },
          interaction: {
            id: interactionId,
            state: 'WRAPUP',
            direction: 'INBOUND',
            voiceWrapupPolicy: 'VOICE_NOTE_V1',
            version: '20',
            caller: null,
            queue: null,
            offerExpiresAt: null,
            answeredAt: null,
            endedAt: null,
          },
        }),
      }),
    );
    await page.route('**/wrapup-v1', async (route) => {
      submitted = route.request().postDataJSON() as Record<string, unknown>;
      attempts.push(submitted);
      saved = true;
      if (outcome === 'unknown' && attempts.length === 1) {
        await route.abort('connectionreset');
        return;
      }
      if (outcome === 'unknown' && attempts.length === 2) {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'UNAUTHORIZED' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          interactionId,
          policyVersion: 1,
          state: 'COMPLETED',
          disposition: 'CUSTOMER_ASSISTED',
          note: 'Test 😀\nplain text',
          recordedAt: '2026-10-17T07:00:00.000Z',
          legacy: false,
        }),
      });
    });
    await page.route('**/wrapup-result', (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'RESULT_NOT_COMMITTED' }),
      }),
    );
    await page.route('**/wrapup-commands/*', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'COMMAND_NOT_FOUND' }),
      }),
    );
    await page.goto('/');
    await page.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
    await expect(page.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeDisabled();
    await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('😀'.repeat(2001));
    await expect(page.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeDisabled();
    await page
      .getByRole('textbox', { name: th('workspace:wrapup.note') })
      .fill('  Test 😀\r\nplain text  ');
    await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    if (outcome === 'unknown') {
      await expect(page.getByText(thRegExp('workspace:wrapup.unknown'))).toBeVisible();
      await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toBeDisabled();
      await page.getByRole('button', { name: th('workspace:wrapup.checkResult') }).click();
      await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toBeDisabled();
      await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
      await expect(page.getByText(thRegExp('workspace:wrapup.unknown'))).toBeVisible();
      await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toBeDisabled();
      await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    }
    await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
    const history = page.getByRole('link', { name: th('workspace:wrapup.history') });
    await expect(history).toHaveAttribute('target', 'dcontact-console|localhost:5174|demo');
    const historyUrl = new URL((await history.getAttribute('href'))!);
    expect(historyUrl.searchParams.get('interaction')).toBe(interactionId);
    expect(historyUrl.searchParams.get('view')).toBe('agent-history');
    expect([...historyUrl.searchParams.keys()].sort()).toEqual(['interaction', 'tenant', 'view']);
    if (outcome === 'success') {
      const timeOrigin = await page.evaluate(() => performance.timeOrigin);
      await page
        .context()
        .route(`${historyUrl.origin}/**`, (route) =>
          route.fulfill({ contentType: 'text/html', body: '<p>History destination fixture</p>' }),
        );
      const opened = page.waitForEvent('popup');
      await history.click();
      const resultPage = await opened;
      await expect(resultPage.getByText('History destination fixture')).toBeVisible();
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
      await resultPage.close();
    }
    await expect(page.getByText('Test 😀\nplain text', { exact: true })).toBeVisible();
    expect(submitted).toMatchObject({
      disposition: 'CUSTOMER_ASSISTED',
      note: 'Test 😀\nplain text',
    });
    expect(submitted?.commandId).toEqual(expect.any(String));
    if (outcome === 'unknown') {
      expect(attempts[1]).toEqual(attempts[0]);
      expect(attempts[2]).toEqual(attempts[0]);
    }
    await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveCount(0);
  });
}

test('an Agent sends a disposition from WRAPUP and waits for the authoritative snapshot', async ({
  page,
}) => {
  let completed = false;
  let requestBody: Record<string, unknown> | undefined;
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: completed ? 'AVAILABLE' : 'ACW',
        },
        interaction: completed
          ? null
          : {
              id: '9a8a5477-aa53-4254-ae68-a21ab64cc2bb',
              state: 'WRAPUP',
              version: '19',
              caller: '081-234-5678',
              queue: { id: 'queue-service', name: 'Customer Service' },
              offerExpiresAt: null,
              answeredAt: '2026-09-06T10:00:00.000Z',
              endedAt: '2026-09-06T10:03:00.000Z',
            },
      }),
    }),
  );
  await page.route('**/wrapup', async (route) => {
    requestBody = route.request().postDataJSON() as Record<string, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 100));
    completed = true;
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        interactionId: '9a8a5477-aa53-4254-ae68-a21ab64cc2bb',
        state: 'COMPLETED',
        disposition: 'CUSTOMER_ASSISTED',
      }),
    });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.title') })).toBeVisible();
  await page.getByRole('button', { name: th('workspace:wrapup.assisted') }).focus();
  await expect(page.getByRole('button', { name: th('workspace:wrapup.assisted') })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(th('workspace:wrapup.pending'))).toBeVisible();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.title') })).toHaveCount(0);
  expect(requestBody).toMatchObject({ disposition: 'CUSTOMER_ASSISTED' });
  expect(requestBody?.commandId).toEqual(expect.any(String));
});

// AM3 tenant dispositions
const AM3_INTERACTION = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
const choices = (patch: Record<string, unknown> = {}) => ({
  required: true,
  defaultDispositionId: null,
  dispositions: [
    ['d1', 'SOLD', 'Sales', 'CUSTOMER_ASSISTED'],
    ['d2', 'CALL_BACK', 'Sales', 'FOLLOW_UP_REQUIRED'],
    ['d3', 'NO_ANSWER', 'Service', 'FOLLOW_UP_REQUIRED'],
  ].map(([id, code, category, outcomeKind]) => ({
    id,
    code,
    name: { th: `TH ${code}`, en: code },
    category,
    outcomeKind,
  })),
  ...patch,
});

async function openAm3(
  page: import('@playwright/test').Page,
  options: {
    dispositions?: () => unknown;
    /** the first N reads of the choices fail with HTTP 500 */
    choiceFailures?: number;
    save: (
      body: Record<string, unknown>,
      attempt: number,
    ) => 'abort' | { status: number; body: unknown } | 'ok';
  },
) {
  const bodies: Record<string, unknown>[] = [];
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1 },
        agent: { id: 'agent', displayName: 'Agent', extension: '1000', state: 'ACW' },
        interaction: {
          id: AM3_INTERACTION,
          state: 'WRAPUP',
          direction: 'INBOUND',
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '20',
          caller: null,
          queue: null,
          offerExpiresAt: null,
          answeredAt: null,
          endedAt: null,
        },
      },
    }),
  );
  let choiceFailures = options.choiceFailures ?? 0;
  await page.route('**/interactions/*/dispositions', (route) => {
    if (choiceFailures > 0) {
      choiceFailures -= 1;
      return route.fulfill({ status: 500, json: { code: 'INTERNAL' } });
    }
    const body = options.dispositions?.();
    return body
      ? route.fulfill({ json: body })
      : route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
  });
  await page.route('**/wrapup-v1', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    bodies.push(body);
    const answer = options.save(body, bodies.length);
    if (answer === 'abort') return route.abort('connectionreset');
    if (answer !== 'ok') return route.fulfill({ status: answer.status, json: answer.body });
    return route.fulfill({
      json: {
        interactionId: AM3_INTERACTION,
        policyVersion: 1,
        state: 'COMPLETED',
        disposition: 'FOLLOW_UP_REQUIRED',
        ...(body.dispositionId
          ? {
              dispositionId: body.dispositionId,
              dispositionCode: 'NO_ANSWER',
              dispositionName: { th: 'TH NO_ANSWER', en: 'NO_ANSWER' },
            }
          : {}),
        note: body.note,
        recordedAt: '2026-12-14T03:00:00.000Z',
        legacy: false,
      },
    });
  });
  await page.route('**/wrapup-result', (route) =>
    route.fulfill({ status: 409, json: { code: 'RESULT_NOT_COMMITTED' } }),
  );
  await page.route('**/wrapup-commands/*', (route) =>
    route.fulfill({ status: 404, json: { code: 'COMMAND_NOT_FOUND' } }),
  );
  await page.goto('/');
  return bodies;
}

test('AM3 voice wrap-up lists results under categories, shows the follow-up hint, saves the id and the saved panel shows the name', async ({
  page,
}) => {
  const bodies = await openAm3(page, { dispositions: () => choices(), save: () => 'ok' });
  await expect(page.getByText('Sales', { exact: true })).toBeVisible();
  await expect(page.getByText('Service', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('called');
  await expect(page.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeDisabled();
  await page.getByRole('radio', { name: 'TH NO_ANSWER' }).check();
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  await expect(page.getByText('TH NO_ANSWER')).toBeVisible();
  expect(bodies).toEqual([{ dispositionId: 'd3', note: 'called', commandId: expect.any(String) }]);
});

test('AM3 voice wrap-up without the endpoint keeps the two fixed results and the old body', async ({
  page,
}) => {
  const bodies = await openAm3(page, { save: () => 'ok' });
  await page.getByRole('button', { name: th('workspace:wrapup.followUp') }).click();
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('later');
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  expect(bodies[0]).toMatchObject({ disposition: 'FOLLOW_UP_REQUIRED' });
  expect(bodies[0]).not.toHaveProperty('dispositionId');
});

test('AM3 an optional queue shows the default that applies and saves without a choice', async ({
  page,
}) => {
  const bodies = await openAm3(page, {
    dispositions: () => choices({ required: false, defaultDispositionId: 'd1' }),
    save: () => 'ok',
  });
  await expect(page.getByRole('radio', { name: 'TH SOLD' })).toBeChecked();
  await expect(
    page.getByText(th('workspace:wrapup.dispositionDefault', { name: 'TH SOLD' })),
  ).toBeVisible();
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('ok');
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  expect(bodies).toEqual([{ note: 'ok', commandId: expect.any(String) }]);
});

test('AM3 a lost answer retries the same dispositionId body', async ({ page }) => {
  const bodies = await openAm3(page, {
    dispositions: () => choices(),
    save: (_body, attempt) => (attempt === 1 ? 'abort' : 'ok'),
  });
  await page.getByRole('radio', { name: 'TH NO_ANSWER' }).check();
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('x');
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByText(thRegExp('workspace:wrapup.unknown'))).toBeVisible();
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(bodies[0]).toMatchObject({ dispositionId: 'd3' });
});

test('AM3 a result disabled meanwhile reloads the list and asks again', async ({ page }) => {
  let list = choices();
  const bodies = await openAm3(page, {
    dispositions: () => list,
    save: (_body, attempt) => {
      if (attempt > 1) return 'ok';
      list = choices({ dispositions: choices().dispositions.slice(0, 1) });
      return { status: 422, body: { code: 'DISPOSITION_NOT_OFFERED', field: 'dispositionId' } };
    },
  });
  await page.getByRole('radio', { name: 'TH NO_ANSWER' }).check();
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('x');
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByText(th('workspace:dispositionNotOffered'))).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(1);
  await expect(page.getByRole('radio').first()).toBeFocused();
  await expect(
    page.getByRole('group', { name: th('workspace:wrapup.choose') }),
  ).toHaveAccessibleDescription(th('workspace:dispositionNotOffered'));
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue('x');
  await page.getByRole('radio', { name: 'TH SOLD' }).check();
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  expect(bodies.map((body) => body.dispositionId)).toEqual(['d3', 'd1']);
});

test('AM3 a failed read of the results shows an error with Retry and keeps Save off until it loads', async ({
  page,
}) => {
  const bodies = await openAm3(page, {
    dispositions: () => choices(),
    choiceFailures: 1,
    save: () => 'ok',
  });
  await expect(page.getByText(th('workspace:wrapup.dispositionLoadFailed'))).toBeVisible();
  await expect(page.getByRole('button', { name: th('workspace:wrapup.assisted') })).toHaveCount(0);
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('kept');
  await expect(page.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeDisabled();
  await page.getByRole('button', { name: th('workspace:wrapup.dispositionRetry') }).click();
  await page.getByRole('radio', { name: 'TH NO_ANSWER' }).check();
  await expect(page.getByRole('textbox', { name: th('workspace:wrapup.note') })).toHaveValue(
    'kept',
  );
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  expect(bodies).toHaveLength(1);
});

test('AM3 a short flat set is a radio group of buttons, with arrow keys moving the choice', async ({
  page,
}) => {
  const flat = choices({
    dispositions: choices()
      .dispositions.slice(0, 2)
      .map((item) => ({ ...item, category: null })),
  });
  const bodies = await openAm3(page, { dispositions: () => flat, save: () => 'ok' });
  const group = page.getByRole('radiogroup', { name: th('workspace:wrapup.choose') });
  await expect(group.getByRole('radio')).toHaveCount(2);
  await group.getByRole('radio').first().click();
  await expect(group.getByRole('radio').first()).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(group.getByRole('radio').nth(1)).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill('k');
  await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  expect(bodies[0]).toMatchObject({ dispositionId: 'd2' });
});
