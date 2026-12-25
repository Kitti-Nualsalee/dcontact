import { test, expect } from './fixtures';
import { th } from './catalog';

test('#1340 a lease refused for work the page does not see is given back later once the phone is gone', async ({
  page,
}) => {
  const answers: number[] = [];
  await page.route('**/api/v1/me/work-session', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    // a dialled call still rings for the first two tries
    if (answers.length < 2) {
      answers.push(409);
      return route.fulfill({ status: 409, json: { code: 'WORK_SESSION_BUSY' } });
    }
    answers.push(204);
    return route.fallback();
  });
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        agent: { id: 'agent-1000', displayName: 'Agent', extension: '1000', state: 'OFFLINE' },
        interaction: null,
      },
    }),
  );
  const held = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/me/work-session') && response.request().method() === 'POST',
  );
  await page.goto('/?tenant=demo');
  await held;
  await page.getByRole('button', { name: th('workspace:media.check') }).click();
  await page.getByRole('button', { name: th('workspace:availability.open') }).click();
  await expect(page.getByRole('status', { name: 'dphone' }).first()).not.toHaveText(
    th('dphone:phase.OFFLINE'),
  );
  await page.evaluate(() =>
    document
      .querySelectorAll('audio')
      .forEach((audio) => audio.dispatchEvent(new Event('e2e:control-disconnected'))),
  );
  await expect.poll(() => answers, { timeout: 20_000 }).toEqual([409, 409, 204]);
  // given back: not asked again
  await page.waitForTimeout(6_000);
  expect(answers).toHaveLength(3);
});
