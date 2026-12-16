import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { en, th } from './catalog';

/** #1267 an Agent sends the call in hand to another queue, and the next Agent sees who sent it */
test.use({ locale: 'th-TH', viewport: { width: 1440, height: 900 } });

const text = (key: string, values: Record<string, string> = {}) => {
  const raw = th(`workspace:transfer.${key}`);
  return Object.entries(values).reduce(
    (line, [name, value]) => line.replace(`{{${name}}}`, value),
    raw,
  );
};
const QUEUES = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'Billing', state: 'FREE' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Claims', state: 'CLOSED' },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Retention', state: 'UNSTAFFED' },
  { id: '44444444-4444-4444-8444-444444444444', name: 'Technical Support', state: 'BUSY' },
];

async function open(
  page: Page,
  values: Record<string, unknown> = {},
  options: { on?: boolean; locale?: string } = {},
) {
  const interaction: Record<string, unknown> = {
    id: '3f0c6c55-9a3e-4a51-9f53-0d7d1d3b8a21',
    state: 'ACTIVE',
    direction: 'INBOUND',
    version: '7',
    caller: '081-234-5678',
    queue: { id: 'queue-service', name: 'Customer Service' },
    offerExpiresAt: null,
    answeredAt: new Date(Date.now() - 95_000).toISOString(),
    endedAt: null,
    recording: { paused: false, confirmed: true },
    transferable: true,
    ...values,
  };
  const asked: Record<string, unknown>[] = [];
  /** what the server does with the next request; the default takes it */
  const server: {
    answer?: { status: number; json: unknown } | 'lost';
    targets?: unknown;
    snapshot?: 'fail';
    hold?: Promise<void>;
  } = {};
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
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    server.snapshot === 'fail'
      ? route.fulfill({ status: 500, json: {} })
      : route.fulfill({
          json: {
            capabilities: options.on === false ? {} : { callTransferV1: 1 },
            agent: {
              id: 'agent-1000',
              displayName: 'Somchai Jaidee',
              extension: '1000',
              state: interaction.state === 'WRAPUP' ? 'ACW' : 'BUSY',
            },
            interaction,
          },
        }),
  );
  await page.route('**/api/v1/workspace/agent/interactions/*/transfer-targets', (route) =>
    server.targets === 'fail'
      ? route.fulfill({ status: 500, json: {} })
      : route.fulfill({ json: { queues: server.targets ?? QUEUES } }),
  );
  await page.route('**/api/v1/workspace/agent/interactions/*/transfers', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    asked.push(body);
    await server.hold;
    if (server.answer === 'lost') return route.abort();
    if (server.answer) return route.fulfill(server.answer);
    interaction.transfer = {
      id: body.transferId,
      status: 'REQUESTED',
      reason: null,
      queueName: QUEUES.find((queue) => queue.id === body.targetQueueId)!.name,
    };
    return route.fulfill({ status: 202, json: { status: 'REQUESTED' } });
  });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somchai Jaidee')).toBeVisible();
  return { interaction, asked, server };
}

/** the frame cuts off what does not fit, so being in the viewport is not enough */
async function inFrame(page: Page, target: Locator) {
  const [frame, box, tabs] = await Promise.all([
    page.locator('.aw-v3').boundingBox(),
    target.boundingBox(),
    page.locator('.aw-v3-main-tabs').boundingBox(),
  ]);
  expect(box!.y).toBeGreaterThanOrEqual(frame!.y);
  expect(box!.y + box!.height).toBeLessThanOrEqual(frame!.y + frame!.height);
  expect(box!.width).toBeLessThanOrEqual(frame!.width);
  return frame!.y + frame!.height - tabs!.y;
}

const button = (page: Page) => page.getByRole('button', { name: text('action'), exact: true });
const panel = (page: Page) => page.getByRole('region', { name: text('title') });
const send = (page: Page, queue: string) =>
  panel(page).getByRole('button', { name: text('send', { queue }) });

async function check(page: Page, name: string) {
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
  const dir = process.env.D1267_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

test('the Agent picks a queue by keyboard, leaves a note and ends with their own wrap-up', async ({
  page,
}) => {
  const { interaction, asked } = await open(page);
  await button(page).focus();
  await page.keyboard.press('Enter');
  const search = panel(page).getByRole('searchbox');
  await expect(search).toBeFocused();
  // Escape closes and gives the focus back
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(button(page)).toBeFocused();
  await page.keyboard.press('Enter');

  const queues = panel(page).getByRole('radio');
  await expect(queues).toHaveCount(4);
  // what takes the call comes first; the rest says why not
  await expect(queues.nth(0)).toBeEnabled();
  await expect(queues.nth(1)).toBeEnabled();
  await expect(queues.nth(2)).toBeDisabled();
  await expect(panel(page)).toContainText(text('state.CLOSED'));
  await expect(panel(page).getByRole('button', { name: text('sendNone') })).toBeDisabled();
  await panel(page)
    .getByRole('radio', { name: /Billing/ })
    .press('Space');
  await panel(page)
    .getByRole('textbox', { name: text('note') })
    .fill(' Charged twice ');
  await check(page, 'transfer-th-queue');
  await send(page, 'Billing').press('Enter');

  const moving = page.getByRole('status').filter({ hasText: text('moving', { queue: 'Billing' }) });
  await expect(moving).toBeVisible();
  await expect(moving).toBeFocused();
  await expect(button(page)).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: th('workspace:recordingControl.title') }),
  ).toHaveCount(0);
  expect(asked).toEqual([
    { transferId: expect.any(String), targetQueueId: QUEUES[0]!.id, note: 'Charged twice' },
  ]);
  // the bar itself says that the customer is not listening any more
  await expect(page.locator('.aw-v3-phonebar')).toContainText(text('barMoving'));
  await check(page, 'transfer-th-moving');

  Object.assign(interaction, {
    state: 'WRAPUP',
    recording: undefined,
    endedAt: new Date().toISOString(),
    transfer: { ...(interaction.transfer as object), status: 'COMPLETED' },
  });
  const done = page.getByRole('status').filter({ hasText: text('done', { queue: 'Billing' }) });
  await expect(done).toBeFocused();
  await expect(page.getByText(text('doneHint'))).toBeVisible();
  await check(page, 'transfer-th-done');
});

test('a failed transfer leaves the call with the Agent and keeps the note', async ({ page }) => {
  const { interaction, asked, server } = await open(page);
  await button(page).click();
  await panel(page)
    .getByRole('radio', { name: /Billing/ })
    .click();
  await panel(page)
    .getByRole('textbox', { name: text('note') })
    .fill('Charged twice');
  // the answer is lost: asking again is the same request
  server.answer = 'lost';
  await send(page, 'Billing').click();
  await expect(panel(page).getByRole('alert')).toHaveText(text('error.unknown'));
  // the queue closed meanwhile: its row says so and another one can be chosen
  server.answer = { status: 202, json: { status: 'FAILED', reason: 'TARGET_NOT_READY' } };
  server.targets = QUEUES.map((queue) =>
    queue.name === 'Billing' ? { ...queue, state: 'CLOSED' } : queue,
  );
  await send(page, 'Billing').click();
  await expect(panel(page).getByRole('alert')).toHaveText(text('error.notReady'));
  await expect(panel(page).getByRole('radio', { name: /Billing/ })).toBeDisabled();
  await check(page, 'transfer-th-refused');
  server.answer = undefined;
  await panel(page)
    .getByRole('radio', { name: /Technical/ })
    .click();
  await send(page, 'Technical Support').click();
  const queue = 'Technical Support';
  await expect(page.getByText(text('moving', { queue }))).toBeVisible();
  expect(asked[1]!.transferId).toBe(asked[0]!.transferId);
  expect(asked[2]!.transferId).not.toBe(asked[0]!.transferId);

  interaction.transfer = {
    ...(interaction.transfer as object),
    status: 'FAILED',
    reason: 'HOLD_FAILED',
  };
  await expect(
    page.getByRole('alert').filter({ hasText: text('failed', { queue }) }),
  ).toBeVisible();
  await expect(button(page)).toBeFocused();
  await check(page, 'transfer-th-failed');
  await button(page).click();
  await expect(page.getByText(text('failed', { queue }))).toHaveCount(0);
  await expect(panel(page).getByRole('textbox', { name: text('note') })).toHaveValue(
    'Charged twice',
  );
});

test('the next Agent sees who sent the call and the note', async ({ page }) => {
  const note = 'Charged twice this month.\nIdentity checked.';
  await open(page, {
    transferredFrom: { agentName: 'Nida Srisuk', queueName: 'Customer Service', note },
  });
  const from = page.getByRole('region', { name: text('fromTitle') });
  await expect(from).toContainText(text('from', { agent: 'Nida Srisuk' }));
  await expect(from).toContainText('Identity checked.');
  await expect(button(page)).toBeEnabled();
  await check(page, 'transfer-th-received');
});

test('the button follows the deployment and the kind of call', async ({ page }) => {
  await open(page, { transferable: false, direction: 'OUTBOUND' });
  await expect(button(page)).toBeDisabled();
  await expect(page.getByText(text('notSupported'))).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, { transferable: undefined });
  await expect(button(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, {}, { on: false });
  await expect(button(page)).toHaveCount(0);
});

test('the list can be loaded again, searched, and is long or empty without breaking', async ({
  page,
}) => {
  const { server } = await open(page);
  server.targets = 'fail';
  await button(page).click();
  await expect(panel(page).getByText(text('loadFailed'))).toBeVisible();
  server.targets = Array.from({ length: 60 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name:
      index === 42
        ? 'Special assistance for long-standing customers with several contracts'
        : `Queue ${index}`,
    state: index % 3 ? 'FREE' : 'BUSY',
  }));
  await panel(page)
    .getByRole('button', { name: text('retry') })
    .click();
  await expect(panel(page).getByRole('radio')).toHaveCount(60);
  await check(page, 'transfer-th-many');
  await panel(page).getByRole('searchbox').fill('special');
  await expect(panel(page).getByRole('radio')).toHaveCount(1);
  await panel(page).getByRole('searchbox').fill('nothing like it');
  await expect(panel(page).getByText(text('noMatch'))).toBeVisible();
});

test('the page says the call is on its way as soon as the server took it', async ({ page }) => {
  const { server } = await open(page);
  let release!: () => void;
  server.hold = new Promise((done) => (release = done));
  await button(page).click();
  await panel(page)
    .getByRole('radio', { name: /Billing/ })
    .click();
  await send(page, 'Billing').click();
  // the answer is shown in the panel, so it does not close before it
  await expect(panel(page).getByRole('button', { name: text('sending') })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeVisible();
  server.snapshot = 'fail';
  release();
  const moving = page.getByText(text('moving', { queue: 'Billing' }));
  await expect(moving).toBeVisible();
  await page.waitForTimeout(2_500);
  await expect(moving).toBeVisible();
  await expect(button(page)).toHaveCount(0);
});

test('a queue that closes while the Agent writes says so and keeps its row', async ({ page }) => {
  await page.clock.install();
  const { server } = await open(page);
  await button(page).click();
  await panel(page)
    .getByRole('radio', { name: /Billing/ })
    .click();
  server.targets = QUEUES.map((queue) =>
    queue.name === 'Billing' ? { ...queue, state: 'CLOSED' } : queue,
  );
  await page.clock.runFor(10_500);
  await expect(panel(page).getByRole('alert')).toHaveText(text('gone', { queue: 'Billing' }));
  await expect(panel(page).getByRole('radio').first()).toBeDisabled();
});

test('a call that ended before the hold says that nothing was transferred', async ({ page }) => {
  await open(page, {
    state: 'WRAPUP',
    recording: undefined,
    endedAt: new Date().toISOString(),
    transfer: { id: 't', status: 'AGENT_LEFT', reason: null, queueName: 'Billing' },
  });
  await expect(page.getByText(text('agentLeft', { queue: 'Billing' }))).toBeVisible();
});

for (const [width, height] of [
  [1280, 720],
  [1440, 900],
] as const)
  test(`the send button stays in view with everything else on the page at ${width}x${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const { server } = await open(page, {
      recording: { paused: true, confirmed: true },
      transferredFrom: {
        agentName: 'Nida Srisuk',
        queueName: 'Customer Service',
        note: 'A long note. '.repeat(40),
      },
      flowData: [{ key: 'memberNo', label: 'Member number', value: '5678' }],
    });
    const name = 'Special assistance for long-standing customers with several contracts at once';
    server.targets = [
      { ...QUEUES[0]!, name },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        name: `Queue ${index}`,
        state: 'FREE',
      })),
    ];
    await button(page).click();
    await panel(page).getByRole('radio').first().click();
    await inFrame(page, send(page, name));
    await check(page, `transfer-th-worst-${width}`);
  });

test.describe('English on a laptop', () => {
  test.use({ locale: 'en-US', viewport: { width: 1280, height: 720 } });
  test('the panel fits', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: en('workspace:transfer.action'), exact: true }).click();
    const region = page.getByRole('region', { name: en('workspace:transfer.title') });
    await region.getByRole('radio', { name: /Technical/ }).click();
    const submit = region.getByRole('button', { name: /Technical Support/ });
    await inFrame(page, submit);
    // and some of what is known about the customer too
    expect(await inFrame(page, submit)).toBeGreaterThan(90);
    await check(page, 'transfer-en-1280');
  });
});
