import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { en, th } from './catalog';

/** #1267 an Agent sends the call in hand to another queue or asks a colleague first */
test.use({ locale: 'th-TH', viewport: { width: 1440, height: 900 } });

const text = (key: string, values: Record<string, string> = {}) => {
  const raw = th(`workspace:transfer.${key}`);
  return Object.entries(values).reduce(
    (line, [name, value]) => line.replaceAll(`{{${name}}}`, value),
    raw,
  );
};
const QUEUES = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'Billing', state: 'FREE' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Claims', state: 'CLOSED' },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Retention', state: 'UNSTAFFED' },
  { id: '44444444-4444-4444-8444-444444444444', name: 'Technical Support', state: 'BUSY' },
];

const AGENTS = [
  {
    id: 'aaaaaaaa-1111-4111-8111-111111111111',
    name: 'Nida Srisuk',
    teamName: 'Billing',
    state: 'FREE',
  },
  {
    id: 'aaaaaaaa-2222-4222-8222-222222222222',
    name: 'Preecha Wong',
    teamName: 'Billing',
    state: 'BUSY',
  },
  {
    id: 'aaaaaaaa-3333-4333-8333-333333333333',
    name: 'Malee Suk',
    teamName: 'Claims',
    state: 'AWAY',
  },
];

async function open(
  page: Page,
  values: Record<string, unknown> = {},
  options: { on?: boolean; idle?: boolean; state?: string } = {},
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
    act?: 'lost';
    consult?: Record<string, unknown>;
  } = {};
  const acted: string[] = [];
  const searched: string[] = [];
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
              state: options.state ?? (interaction.state === 'WRAPUP' ? 'ACW' : 'BUSY'),
            },
            interaction: options.idle ? null : interaction,
            ...(server.consult ? { consult: server.consult } : {}),
          },
        }),
  );
  await page.route('**/api/v1/workspace/agent/interactions/*/transfer-targets', (route) =>
    server.targets === 'fail'
      ? route.fulfill({ status: 500, json: {} })
      : route.fulfill({ json: { queues: server.targets ?? QUEUES } }),
  );
  await page.route('**/api/v1/workspace/agent/interactions/*/consult-targets*', (route) => {
    const search = new URL(route.request().url()).searchParams.get('search') ?? '';
    searched.push(search);
    if (server.targets === 'fail') return route.fulfill({ status: 500, json: {} });
    const agents = AGENTS.filter((agent) =>
      `${agent.name} ${agent.teamName}`.toLowerCase().includes(search.toLowerCase()),
    );
    return route.fulfill({ json: { agents } });
  });
  await page.route('**/api/v1/workspace/agent/transfers/*/*', (route) => {
    acted.push(new URL(route.request().url()).pathname.split('/').slice(-2).join(' '));
    if (server.act === 'lost') return route.abort();
    return route.fulfill({ status: 202, json: { status: 'COMPLETING' } });
  });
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
      kind: body.targetAgentId ? 'CONSULT' : 'QUEUE',
      queueName: QUEUES.find((queue) => queue.id === body.targetQueueId)?.name ?? null,
      agentName: AGENTS.find((agent) => agent.id === body.targetAgentId)?.name ?? null,
    };
    return route.fulfill({ status: 202, json: { status: 'REQUESTED' } });
  });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somchai Jaidee')).toBeVisible();
  return { interaction, asked, acted, searched, server };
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
  panel(page).getByRole('button', { name: text('send', { name: queue }) });

async function check(page: Page, name: string) {
  // colours are judged once they have settled
  await page.evaluate(() =>
    Promise.allSettled(document.getAnimations().map((animation) => animation.finished)),
  );
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id} ${v.nodes.map((node) => node.target.join(' ')).join(', ')}`),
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
  await expect(panel(page).getByRole('alert')).toHaveText(text('refused'));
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
  await expect(panel(page).getByRole('alert')).toHaveText(text('gone', { name: 'Billing' }));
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

const agent = 'Nida Srisuk';
const nida = { id: 'c1', kind: 'CONSULT', reason: null, queueName: null, agentName: agent };
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const steps = (page: Page, key: string) =>
  page.getByRole('region', { name: text(`consult.${key}`, { agent }) });

test('the Agent asks a colleague first, talks and transfers', async ({ page }) => {
  const { interaction, asked, acted, searched } = await open(page);
  await button(page).click();
  // by keyboard: the tab keeps the focus, and the list of the tab follows
  await panel(page)
    .getByRole('tab', { name: text('tab.QUEUE') })
    .focus();
  await page.keyboard.press('ArrowRight');
  await expect(panel(page).getByRole('tab', { name: text('tab.CONSULT') })).toBeFocused();
  const agents = panel(page).getByRole('radio');
  await expect(agents).toHaveCount(3);
  await expect(agents.nth(0)).toBeEnabled();
  await expect(agents.nth(1)).toBeDisabled();
  await expect(panel(page)).toContainText(text('agents.state.BUSY'));
  await expect(panel(page)).toContainText(text('agents.state.AWAY'));
  await agents.nth(0).press('Space');
  // the one chosen stays chosen while the Agent looks for somebody else
  await panel(page).getByRole('searchbox').fill('claims');
  await expect(agents).toHaveCount(1);
  expect(searched).toContain('claims');
  await panel(page)
    .getByRole('textbox', { name: text('note') })
    .fill('Charged twice');
  await check(page, 'consult-th-agent');
  await panel(page)
    .getByRole('button', { name: text('agents.send', { name: agent }) })
    .click();
  await expect(steps(page, 'holding')).toBeFocused();
  expect(asked).toEqual([
    { transferId: expect.any(String), targetAgentId: AGENTS[0]!.id, note: 'Charged twice' },
  ]);
  await expect(page.locator('.aw-v3-phonebar')).toContainText(text('consult.bar'));
  await expect(
    page.getByRole('region', { name: th('workspace:recordingControl.title') }),
  ).toHaveCount(0);

  const { id } = interaction.transfer as { id: string };
  interaction.transfer = { ...nida, id, status: 'RINGING', customerHeldAt: ago(8) };
  await expect(steps(page, 'ringing')).toContainText(text('consult.ringHint'));
  await expect(steps(page, 'ringing').getByRole('timer')).toContainText('0:0');
  await expect(page.getByRole('button', { name: text('consult.complete') })).toHaveCount(0);
  await check(page, 'consult-th-ringing');
  // the way back does not turn into the transfer under the pointer
  const back = page.getByRole('button', { name: text('consult.return') });
  const before = await back.boundingBox();

  interaction.transfer = { ...nida, id, status: 'TALKING', customerHeldAt: ago(41) };
  const talking = steps(page, 'talking');
  await expect(talking).toContainText(text('consult.hangupHint', { agent }));
  expect(await back.boundingBox()).toEqual(before);
  await check(page, 'consult-th-talking');
  await talking.getByRole('button', { name: text('consult.complete') }).click();
  expect(acted).toEqual([`${id} complete`]);
  interaction.transfer = { ...nida, id, status: 'COMPLETING', customerHeldAt: ago(45) };
  await expect(steps(page, 'completing')).toBeFocused();
  await expect(page.getByRole('button', { name: text('consult.return') })).toHaveCount(0);
  Object.assign(interaction, {
    state: 'WRAPUP',
    recording: undefined,
    endedAt: new Date().toISOString(),
    transfer: { ...nida, id, status: 'COMPLETED', customerHeldAt: ago(46) },
  });
  await expect(page.getByText(text('consult.done', { agent }))).toBeVisible();
});

test('a colleague who does not answer gives the customer back, and the Agent is told', async ({
  page,
}) => {
  const { interaction, acted, server } = await open(page, {
    transfer: { ...nida, status: 'TALKING', customerHeldAt: ago(245) },
  });
  const talking = steps(page, 'talking');
  await expect(talking.getByRole('alert')).toHaveText(text('consult.holdWarning'));
  await check(page, 'consult-th-warning');
  // the answer is lost: the button is there for another try
  server.act = 'lost';
  await talking.getByRole('button', { name: text('consult.return') }).click();
  await expect(talking.getByRole('alert')).toHaveText(text('consult.actFailed'));
  server.act = undefined;
  await talking.getByRole('button', { name: text('consult.return') }).click();
  expect(acted).toEqual(['c1 return', 'c1 return']);
  interaction.transfer = { ...nida, status: 'RETURNING', reason: 'NO_ANSWER' };
  await expect(steps(page, 'returning')).toBeFocused();
  interaction.transfer = { ...nida, status: 'RETURNED', reason: 'NO_ANSWER' };
  const back = page
    .getByRole('alert')
    .filter({ hasText: text('consult.back.noAnswer', { agent }) });
  await expect(back).toBeVisible();
  await expect(button(page)).toBeFocused();
  await check(page, 'consult-th-noanswer');
  await page.getByRole('button', { name: text('dismiss') }).click();
  await expect(back).toHaveCount(0);
});

test('only the ways the queue leaves open are offered', async ({ page }) => {
  await open(page, { transferKinds: ['CONSULT'] });
  await button(page).click();
  await expect(panel(page).getByRole('tab')).toHaveText([text('tab.CONSULT')]);
  await expect(panel(page).getByRole('radio')).toHaveCount(3);
  await expect(panel(page).getByText(text('only.CONSULT'))).toBeVisible();
  await check(page, 'one-way-th');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, { transferKinds: [] });
  await expect(button(page)).toBeDisabled();
  await expect(page.getByText(text('closedByQueue'))).toBeVisible();
  await check(page, 'closed-by-queue-th');
});

test('a search that fails says so instead of showing other names', async ({ page }) => {
  const { server } = await open(page);
  await button(page).click();
  await panel(page)
    .getByRole('tab', { name: text('tab.CONSULT') })
    .click();
  await expect(panel(page).getByRole('radio')).toHaveCount(3);
  server.targets = 'fail';
  await panel(page).getByRole('searchbox').fill('claims');
  await expect(panel(page).getByRole('alert').first()).toHaveText(text('agents.loadFailed'));
  await expect(panel(page).getByRole('radio')).toHaveCount(0);
  server.targets = undefined;
  await panel(page)
    .getByRole('button', { name: text('retry') })
    .click();
  await expect(panel(page).getByRole('radio')).toHaveCount(1);
});

test('an Agent whose own part ended is told where the customer went', async ({ page }) => {
  await open(page, {
    state: 'WRAPUP',
    recording: undefined,
    endedAt: new Date().toISOString(),
    transfer: { ...nida, status: 'AGENT_LEFT', customerHeldAt: ago(9) },
  });
  await expect(page.getByText(text('consult.requeued'))).toBeVisible();
});

test('the colleague sees who calls, the note once they talk, and can end it', async ({ page }) => {
  const { acted, server } = await open(page, {}, { idle: true, state: 'BUSY' });
  const call = { id: 'c1', agentName: agent, queueName: 'Customer Service', note: null };
  server.consult = { ...call, status: 'RINGING' };
  await page.reload();
  await expect(steps(page, 'incoming')).toContainText('Customer Service');
  await check(page, 'consult-th-incoming');
  server.consult = { ...call, status: 'TALKING', note: 'Charged twice' };
  const asked = steps(page, 'asked');
  await expect(asked).toContainText('Charged twice');
  await expect(page.getByText(th('workspace:layout.noCurrent'))).toHaveCount(0);
  await check(page, 'consult-th-asked');
  await asked.getByRole('button', { name: text('consult.leave') }).click();
  expect(acted).toEqual(['c1 leave']);
  // the button went away: the focus stays with the call
  server.consult = { ...call, status: 'COMPLETING', note: null };
  await expect(steps(page, 'receiving')).toBeFocused();
  server.consult = undefined;
  await expect(asked).toHaveCount(0);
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
    await panel(page)
      .getByRole('tab', { name: text('tab.CONSULT') })
      .click();
    await panel(page).getByRole('radio').first().click();
    await inFrame(
      page,
      panel(page).getByRole('button', { name: text('agents.send', { name: agent }) }),
    );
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
    await region.getByRole('tab', { name: en('workspace:transfer.tab.CONSULT') }).click();
    await region.getByRole('radio', { name: /Nida/ }).click();
    await inFrame(page, region.getByRole('button', { name: /Nida/ }));
    await check(page, 'consult-en-1280');
  });
});
