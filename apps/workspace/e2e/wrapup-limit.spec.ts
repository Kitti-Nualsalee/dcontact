import { expect, test, type Page } from '@playwright/test';
import { th } from './catalog';

const interactionId = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
const dispositionId = '2f5e31f7-6a0f-4a0f-8a39-2f3e3a3f1c11';

/** A call in wrap-up whose queue gives `closesInSec` seconds and starts the note with a template */
async function harness(page: Page, closesInSec: number, refuse = false, closedByServer = true) {
  const submitted: Record<string, unknown>[] = [];
  const state = { saved: false };
  const result = (note: string) => ({
    interactionId,
    policyVersion: 1,
    state: 'COMPLETED',
    disposition: 'CUSTOMER_ASSISTED',
    dispositionId,
    dispositionCode: 'CUSTOMER_ASSISTED',
    dispositionName: { th: 'Assisted', en: 'Assisted' },
    autoClosed: true,
    note,
    recordedAt: '2026-12-15T07:00:00.000Z',
    legacy: false,
  });
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1 },
        agent: { id: 'agent', displayName: 'Agent', extension: '1000', state: 'ACW' },
        interaction: state.saved
          ? null
          : {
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
      },
    }),
  );
  await page.route('**/interactions/*/dispositions', (route) =>
    route.fulfill({
      json: {
        required: true,
        defaultDispositionId: dispositionId,
        dispositions: [
          {
            id: dispositionId,
            code: 'CUSTOMER_ASSISTED',
            name: { th: 'Assisted', en: 'Assisted' },
            category: null,
            outcomeKind: 'CUSTOMER_ASSISTED',
          },
        ],
        afterWork: { noteTemplate: 'Reason:\nResult:', closesInSec },
      },
    }),
  );
  await page.route('**/wrapup-v1', (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    submitted.push(body);
    if (refuse) return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
    state.saved = true;
    return route.fulfill({ json: result(String(body.note)) });
  });
  await page.route('**/wrapup-result', (route) => {
    if (!closedByServer) return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
    state.saved = true;
    return route.fulfill({ json: result('') });
  });
  return submitted;
}

const note = (page: Page) => page.getByLabel(th('workspace:wrapup.note'), { exact: true });

test('AM2.2 the note starts from the template, which has to be filled in to save by hand', async ({
  page,
}) => {
  const submitted = await harness(page, 600);
  await page.goto('/');
  await expect(note(page)).toHaveValue('Reason:\nResult:');
  await expect(page.getByRole('timer')).toContainText(/(10:00|9:\d\d)/);
  const save = page.getByRole('button', { name: th('workspace:wrapup.submit'), exact: true });
  await expect(save).toBeDisabled();
  await expect(page.getByText(th('workspace:wrapup.templateUnfilled'))).toBeVisible();
  await note(page).fill('Reason: bill\nResult: sent');
  await save.click();
  await expect(page.getByText(th('workspace:wrapup.saved'))).toBeVisible();
  expect(submitted[0]).toMatchObject({ note: 'Reason: bill\nResult: sent' });
  expect(submitted[0]).not.toHaveProperty('timedOut');
});

test('AM2.2 when the time is up what the Agent typed is saved', async ({ page }) => {
  const submitted = await harness(page, 4);
  await page.goto('/');
  await note(page).fill('Reason: bill');
  await expect(page.getByText(th('workspace:wrapup.autoClosed'))).toBeVisible({ timeout: 10_000 });
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ note: 'Reason: bill', dispositionId, timedOut: true });
});

test('AM2.2 an untouched template is not saved as a note', async ({ page }) => {
  const submitted = await harness(page, 2, false, false);
  await page.goto('/');
  await expect(page.getByText(th('workspace:wrapup.autoClosed'))).toBeVisible({ timeout: 15_000 });
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ note: '', timedOut: true });
  await expect(page.getByText(th('workspace:wrapup.noNote'))).toBeVisible();
});

test('AM2.2 an untouched page lets another page save first', async ({ page }) => {
  const submitted = await harness(page, 2);
  await page.goto('/');
  await expect(page.getByText(th('workspace:wrapup.autoClosed'))).toBeVisible({ timeout: 15_000 });
  expect(submitted).toHaveLength(0);
});

test('AM2.2 a note that is too long is cut to what fits, and the whole text stays to copy', async ({
  page,
}) => {
  const submitted = await harness(page, 4);
  await page.goto('/');
  await note(page).fill('x'.repeat(2001));
  const saved = page.getByRole('heading', { name: th('workspace:wrapup.saved') });
  await expect(saved).toBeFocused({ timeout: 10_000 });
  expect(submitted[0]).toMatchObject({ note: 'x'.repeat(2000), timedOut: true });
  await expect(page.getByText('x'.repeat(2001), { exact: true })).toBeVisible();
});

test('AM2.2 a page that could not save shows what the server recorded and keeps the note', async ({
  page,
}) => {
  await harness(page, 3, true);
  await page.goto('/');
  await note(page).fill('Reason: bill');
  await expect(page.getByRole('timer')).toHaveText(th('workspace:wrapup.timeUpFailed'));
  await expect(page.getByText(th('workspace:wrapup.autoClosed'))).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText(th('workspace:wrapup.unsavedNote'))).toBeVisible();
  await expect(page.getByText('Reason: bill', { exact: true })).toBeVisible();
});

test.describe('in the shell', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  for (const away of ['tab', 'pane'] as const)
    test(`AM2.2 the note is saved in time with the form behind another ${away}`, async ({
      page,
    }) => {
      await page.route('**/api/v1/me/navigation', (route) =>
        route.fulfill({
          json: {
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
                  {
                    id: 'work',
                    labelKey: 'navigation.sections.work',
                    items: [{ appId: 'agent-workspace' }],
                  },
                ],
              },
            ],
            pins: { appIds: ['agent-workspace'], source: 'TENANT', revision: 0 },
            limits: { maxPins: 15 },
            features: { shellV2: true },
          },
        }),
      );
      const submitted = await harness(page, 6);
      await page.goto('/');
      await note(page).fill('Reason: bill');
      const tab = page.getByRole('tab', { name: th('workspace:layout.inspector.tabs.wrapup') });
      await expect(tab).toContainText(/0:0\d/);
      if (away === 'tab')
        await page
          .getByRole('tab', { name: th('workspace:layout.inspector.tabs.details') })
          .click();
      else
        await page
          .getByRole('button', { name: th('workspace:layout.inspector.close') })
          .first()
          .click();
      await expect(note(page)).toHaveCount(0);
      await expect.poll(() => submitted.length, { timeout: 10_000 }).toBe(1);
      expect(submitted[0]).toMatchObject({ note: 'Reason: bill', timedOut: true });
    });
});
