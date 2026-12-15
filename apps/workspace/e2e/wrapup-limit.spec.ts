import { expect, test, type Page } from '@playwright/test';
import { th } from './catalog';

const interactionId = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
const dispositionId = '2f5e31f7-6a0f-4a0f-8a39-2f3e3a3f1c11';

/** A call in wrap-up whose queue gives `closesInSec` seconds and starts the note with a template */
async function harness(page: Page, closesInSec: number, refuse = false) {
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
  const submitted = await harness(page, 3);
  await page.goto('/');
  await expect(page.getByText(th('workspace:wrapup.autoClosed'))).toBeVisible({ timeout: 10_000 });
  expect(submitted[0]).toMatchObject({ note: '', timedOut: true });
  await expect(page.getByText(th('workspace:wrapup.noNote'))).toBeVisible();
});

test('AM2.2 a page that could not save shows what the server recorded', async ({ page }) => {
  await harness(page, 2, true);
  await page.goto('/');
  await expect(note(page)).toBeVisible();
  await expect(page.getByText(th('workspace:wrapup.autoClosed'))).toBeVisible({ timeout: 25_000 });
});
