import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { th } from './catalog';

/**
 * #1044 web chat in the Agent Workspace: an offer arrives while the Agent works in another room, the
 * Agent accepts it, answers, ends the chat and records the result. The API is simulated by routes, so
 * this checks the screen only; routing, permissions and storage are covered by the API integration test.
 * `WEBCHAT_EVIDENCE_DIR=<dir>` saves screenshots for the PR.
 */
test.use({ locale: 'th-TH', viewport: { width: 1280, height: 800 } });

const navigation = {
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
        { id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'agent-workspace' }] },
      ],
    },
  ],
  pins: { appIds: ['agent-workspace'], source: 'TENANT', revision: 0 },
  limits: { maxPins: 15 },
  features: { shellV2: true },
};

interface Message {
  id: string;
  at: string;
  from: 'visitor' | 'agent' | 'system';
  text?: string;
  event?: string;
  clientId?: string;
  other?: string;
  delivery?: 'SENDING' | 'FAILED';
}

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const ROOM = '11111111-1111-4111-8111-111111111111';
const OFFER = '22222222-2222-4222-8222-222222222222';
const LINE_ROOM = '33333333-3333-4333-8333-333333333333';

function chat(id: string, label: string, patch: Record<string, unknown> = {}) {
  return {
    interactionId: id,
    channel: 'WEBCHAT',
    state: 'ACTIVE',
    visitorLabel: label,
    origin: 'https://shop.demo-retail.test',
    queueName: 'Online Sales',
    queuedAt: ago(600),
    offerExpiresAt: null,
    answeredAt: ago(480),
    endedAt: null,
    endReason: null,
    visitorOnline: true,
    idleClosesAt: null,
    lastMessage: null,
    visitorMessageCount: 0,
    ...patch,
  };
}

async function open(
  page: Page,
  options: {
    line?: boolean;
    channel?: Record<string, unknown>;
    icon?: 'slow';
    /** AM3 the dispositions endpoint: absent = flag off (404) */
    dispositions?: Record<string, unknown>;
    /** answer the next save with DISPOSITION_NOT_OFFERED and use these choices afterwards */
    notOfferedThen?: Record<string, unknown>;
    /** the first N reads of the choices fail with HTTP 500 */
    choiceFailures?: number;
    /** #1331 the chat came from a bot that handed it over */
    room?: Record<string, unknown>;
  } = {},
) {
  const messages = new Map<string, Message[]>([
    [
      ROOM,
      [
        { id: 'm1', at: ago(590), from: 'visitor', text: 'Where is my order from the 20th?' },
        { id: 'm2', at: ago(480), from: 'system', event: 'AGENT_JOINED' },
        {
          id: 'm3',
          at: ago(470),
          from: 'agent',
          text: 'Happy to help. May I have the order number?',
        },
        { id: 'm4', at: ago(60), from: 'visitor', text: 'SO-2569-118842' },
      ],
    ],
    [OFFER, [{ id: 'o1', at: ago(5), from: 'visitor', text: 'Do you ship to Chiang Mai?' }]],
  ]);
  messages.set(LINE_ROOM, [
    { id: 'l1', at: ago(120), from: 'visitor', text: 'Hello, is the red bag in stock?' },
    { id: 'l2', at: ago(100), from: 'system', event: 'AGENT_JOINED' },
    { id: 'l3', at: ago(90), from: 'agent', text: 'Yes, we have two left.', delivery: 'SENDING' },
    { id: 'l4', at: ago(60), from: 'visitor', other: 'sticker' },
    { id: 'l5', at: ago(40), from: 'agent', text: 'Shall I hold one?', delivery: 'FAILED' },
  ]);
  const iconReads: string[] = [];
  const server = {
    deliveries: new Map<string, string>(),
    chats: options.line
      ? [
          chat(LINE_ROOM, 'Somchai', {
            channel: 'LINE',
            origin: 'Demo Shop',
            channelId: 'c-line-1',
            channelName: 'Shop LINE',
            channelHasIcon: false,
            visitorOnline: null,
            answeredAt: ago(100),
            ...options.channel,
          }),
        ]
      : [
          chat(ROOM, 'A1B2', options.room),
          chat(OFFER, 'G7H8', {
            state: 'ASSIGNED',
            answeredAt: null,
            queuedAt: ago(5),
            offerExpiresAt: new Date(Date.now() + 25_000).toISOString(),
          }),
        ],
    wrapups: [] as Record<string, unknown>[],
    choiceReads: 0,
    iconReads,
  };
  const view = () =>
    server.chats.map((entry) => {
      const all = messages.get(entry.interactionId) ?? [];
      return {
        ...entry,
        lastMessage: all.at(-1) ?? null,
        visitorMessageCount: all.filter((message) => message.from === 'visitor').length,
      };
    });
  const patch = (id: string, change: Record<string, unknown>) => {
    server.chats = server.chats.map((entry) =>
      entry.interactionId === id ? { ...entry, ...change } : entry,
    );
  };

  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ json: navigation }));
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1, webchatV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somying Jaidee',
          extension: '1000',
          state: 'BUSY',
        },
        interaction: null,
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/webchat', (route) =>
    route.fulfill({ json: { maxChatsPerAgent: 3, chats: view() } }),
  );
  await page.route('**/api/v1/workspace/agent/webchat/channels/**', async (route) => {
    iconReads.push(route.request().url());
    if (options.icon === 'slow') await new Promise((resolve) => setTimeout(resolve, 1500));
    return route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
  });
  await page.route('**/api/v1/workspace/agent/webchat/*/messages**', async (route) => {
    const request = route.request();
    const id = new URL(request.url()).pathname.split('/').at(-2)!;
    const all = messages.get(id) ?? [];
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as { commandId: string; text: string };
      const message: Message = {
        id: `sent-${all.length}`,
        at: new Date().toISOString(),
        from: 'agent',
        text: body.text,
        clientId: body.commandId,
      };
      messages.set(id, [...all, message]);
      return route.fulfill({ status: 201, json: { message } });
    }
    const after = new URL(request.url()).searchParams.get('after');
    const page_ = after ? all.filter((message) => message.at > after) : all;
    return route.fulfill({ json: { messages: page_, cursor: page_.at(-1)?.at ?? after } });
  });
  await page.route('**/api/v1/workspace/agent/webchat/*/deliveries', (route) =>
    route.fulfill({
      json: {
        deliveries: [...server.deliveries].map(([id, delivery]) => ({ id, delivery })),
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/webchat/*/accept', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    patch(id, { state: 'ACTIVE', answeredAt: new Date().toISOString(), offerExpiresAt: null });
    messages.set(id, [
      ...(messages.get(id) ?? []),
      { id: 'joined', at: new Date().toISOString(), from: 'system', event: 'AGENT_JOINED' },
    ]);
    return route.fulfill({ json: { interactionId: id, state: 'ACTIVE' } });
  });
  await page.route('**/api/v1/workspace/agent/webchat/*/end', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    patch(id, { state: 'WRAPUP', endedAt: new Date().toISOString(), endReason: 'AGENT_ENDED' });
    messages.set(id, [
      ...(messages.get(id) ?? []),
      { id: 'ended', at: new Date().toISOString(), from: 'system', event: 'AGENT_ENDED' },
    ]);
    return route.fulfill({ json: { interactionId: id, state: 'WRAPUP' } });
  });
  let dispositions = options.dispositions;
  let choiceFailures = options.choiceFailures ?? 0;
  await page.route('**/api/v1/workspace/agent/interactions/*/dispositions', (route) => {
    server.choiceReads += 1;
    if (choiceFailures > 0) {
      choiceFailures -= 1;
      return route.fulfill({ status: 500, json: { code: 'INTERNAL' } });
    }
    return dispositions
      ? route.fulfill({ json: dispositions })
      : route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
  });
  let refuseNext = Boolean(options.notOfferedThen);
  await page.route('**/api/v1/workspace/agent/interactions/*/wrapup-v1', (route) => {
    const body = route.request().postDataJSON() as Record<string, string>;
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    server.wrapups.push({ id, ...body });
    if (refuseNext) {
      refuseNext = false;
      dispositions = options.notOfferedThen;
      return route.fulfill({
        status: 422,
        json: { code: 'DISPOSITION_NOT_OFFERED', field: 'dispositionId' },
      });
    }
    server.chats = server.chats.filter((entry) => entry.interactionId !== id);
    return route.fulfill({
      json: {
        interactionId: id,
        policyVersion: 1,
        state: 'COMPLETED',
        disposition: body.disposition ?? 'CUSTOMER_ASSISTED',
        ...(body.dispositionId
          ? {
              dispositionId: body.dispositionId,
              dispositionCode: 'CODE',
              dispositionName: { th: 'TH', en: 'Result name' },
            }
          : {}),
        note: body.note,
        recordedAt: new Date().toISOString(),
        recordedAtSource: 'SERVER_COMMIT',
        legacy: false,
      },
    });
  });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somying Jaidee')).toBeVisible();
  return server;
}

async function evidence(page: Page, name: string) {
  const dir = process.env.WEBCHAT_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

const visitor = (code: string) => th('workspace:chat.visitor', { code });

test('an offer arrives beside the room in view; the Agent accepts, answers, ends the chat and saves the result', async ({
  page,
}) => {
  const server = await open(page);
  const composer = page.getByRole('textbox', { name: th('workspace:chat.composer.label') });
  const log = page.getByRole('log');

  // the room in hand is in view with its conversation; the offer is a card, not a dialog
  await expect(log).toContainText('SO-2569-118842');
  await expect(log).toContainText(th('workspace:chat.system.joined', { agent: 'Somying Jaidee' }));
  await expect(page.getByText(th('workspace:chat.capacity', { count: 1, max: 3 }))).toBeVisible();
  const offers = page.getByRole('region', { name: th('workspace:chat.offer.region') });
  await expect(offers).toContainText(
    th('workspace:chat.offer.title', { visitor: visitor('G7H8') }),
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await evidence(page, 'workspace-webchat-offer');

  // a draft belongs to its room and survives accepting another chat
  await composer.fill('Checking with the warehouse');
  await offers.getByRole('button', { name: th('workspace:chat.offer.accept') }).click();
  await expect(page.getByRole('heading', { level: 2 }).filter({ hasText: 'x' })).toHaveCount(0);
  await expect(log).toContainText('Do you ship to Chiang Mai?');
  await expect(composer).toHaveValue('');
  await expect(composer).toBeFocused();
  await expect(page.getByText(th('workspace:chat.capacity', { count: 2, max: 3 }))).toBeVisible();
  await page.getByRole('button', { name: new RegExp(`^${visitor('A1B2')}`) }).click();
  await expect(composer).toHaveValue('Checking with the warehouse');

  // Enter sends, Shift+Enter makes a new line, and the sent message shows once
  await composer.press('Shift+Enter');
  await composer.pressSequentially('one moment please');
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(log.getByText('Checking with the warehouse\none moment please')).toHaveCount(1);
  await evidence(page, 'workspace-webchat-room');

  // ending asks once, in the header, without a modal
  await page.getByRole('button', { name: th('workspace:chat.end') }).click();
  await expect(page.getByText(th('workspace:chat.endConfirm'))).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText(th('workspace:chat.endConfirm'))).toHaveCount(0);
  await page.getByRole('button', { name: th('workspace:chat.end') }).click();
  await page.getByRole('button', { name: th('workspace:chat.end') }).click();
  await expect(page.getByText(th('workspace:chat.closed.hint'))).toBeVisible();
  await expect(composer).toHaveCount(0);

  // the result is recorded in the work panel with the same form as a call
  await page.getByRole('button', { name: th('workspace:chat.closed.goWrapup') }).click();
  const wrapup = page.getByRole('article', { name: th('workspace:chat.wrapup.title') });
  await expect(wrapup.getByRole('button', { name: th('workspace:wrapup.assisted') })).toBeFocused();
  await wrapup.getByRole('button', { name: th('workspace:wrapup.assisted') }).click();
  await wrapup.getByLabel(th('workspace:wrapup.note')).fill('Order located, arriving tomorrow');
  await expect(wrapup.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeEnabled();
  await evidence(page, 'workspace-webchat-wrapup');
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(
    page.getByText(th('workspace:chat.wrapup.saved', { visitor: visitor('A1B2') })),
  ).toBeVisible();
  expect(server.wrapups).toEqual([
    expect.objectContaining({
      id: ROOM,
      disposition: 'CUSTOMER_ASSISTED',
      note: 'Order located, arriving tomorrow',
    }),
  ]);
  // the other room comes into view and the finished one is listed as closed
  await expect(log).toContainText('Do you ship to Chiang Mai?');
  await expect(
    page.getByRole('tab', { name: th('workspace:layout.list.closed', { count: 1 }) }),
  ).toBeVisible();

  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    axe.violations
      .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
      .map((violation) => violation.id),
  ).toEqual([]);
});

test('a LINE chat shows its badge and bot name, a placeholder for a sticker and the delivery of the Agent messages', async ({
  page,
}) => {
  const server = await open(page, { line: true });
  const log = page.getByRole('log');
  const sending = th('workspace:chat.delivery.sending');
  const notDelivered = th('workspace:chat.delivery.failed');

  // the list row and the header carry the LINE tag, and the customer is named by their LINE name
  const row = page.getByRole('button', { name: /^Somchai/ });
  await expect(row.getByText(th('workspace:layout.channelLine'), { exact: true })).toBeVisible();
  await expect(row.getByText(th('workspace:layout.channelWebchat'), { exact: true })).toHaveCount(
    0,
  );
  // #1095: the name the Admin gave the channel is shown beside the tag
  await expect(row.getByText('Shop LINE', { exact: true })).toBeVisible();
  await expect(log).toContainText(
    th('workspace:chat.system.startedLine', { account: 'Demo Shop' }),
  );
  await expect(log).toContainText('Hello, is the red bag in stock?');
  await expect(log).toContainText(th('workspace:chat.other.sticker'));
  // nobody can tell whether a LINE user is online, so no "away" hint is shown
  await expect(page.getByText(th('workspace:chat.bar.visitorAway'))).toHaveCount(0);

  // a message LINE has not confirmed says so, and one it refused says so in plain words
  await expect(log.getByText(sending)).toHaveCount(1);
  await expect(log.getByText(notDelivered)).toHaveCount(1);
  await expect(log.getByRole('button', { name: th('workspace:chat.retrySend') })).toHaveCount(0);
  await evidence(page, 'workspace-line-room');

  // the delivery is read again on its own and the "sending" note goes away
  server.deliveries.set('l3', 'SENT');
  await expect(log.getByText(sending)).toHaveCount(0, { timeout: 15_000 });
  await expect(log.getByText(notDelivered)).toHaveCount(1);
  await expect(log).toContainText('Yes, we have two left.');
});

test('a long channel name is cut with an ellipsis and the queue and End button stay in the header; the icon slot is kept while it loads', async ({
  page,
}) => {
  const name = 'Retail flagship store customer care (Bangkok, Siam Square branch)';
  const server = await open(page, {
    line: true,
    icon: 'slow',
    channel: {
      channelName: name,
      channelHasIcon: true,
      channelIconUpdatedAt: '2026-12-02T03:00:00.000Z',
    },
  });
  const header = page.locator('.aw-chat-room > .aw-v3-context');
  const tag = header.locator('.aw-channel-name');
  // the slot of the icon is there before the image arrives, so nothing moves when it does
  await expect(tag.locator('.aw-channel-icon-pending')).toBeVisible();
  const before = await tag.boundingBox();
  await expect(tag.locator('img.aw-channel-icon')).toBeVisible();
  const after = await tag.boundingBox();
  expect(Math.round(after!.x)).toBe(Math.round(before!.x));
  expect(Math.round(after!.width)).toBe(Math.round(before!.width));
  expect(server.iconReads[0]).toContain('?v=2026-12-02');

  // the name is cut inside its own box and the full name stays readable
  const text = tag.locator('.aw-channel-name-text');
  await expect(text).toHaveText(name);
  expect(await text.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await expect(tag).toHaveAttribute('title', name);
  // the header does not overflow: the queue and the End button are inside it
  const box = (await header.boundingBox())!;
  for (const locator of [
    header.locator('.aw-chat-meta'),
    header.getByRole('button', { name: th('workspace:chat.end') }),
  ]) {
    const inner = (await locator.boundingBox())!;
    expect(inner.x + inner.width).toBeLessThanOrEqual(box.x + box.width + 1);
    expect(inner.width).toBeGreaterThan(20);
  }
});

test('incoming popup: a new chat shows in the middle of the screen without taking focus and is accepted there', async ({
  page,
}) => {
  await open(page);
  const popup = page.getByRole('region', { name: th('workspace:incomingPopup.region') });
  await expect(popup).toContainText(visitor('G7H8'));
  const box = (await popup.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(2);
  expect(Math.abs(box.y + box.height / 2 - 400)).toBeLessThan(2);
  expect(await popup.evaluate((node) => node.contains(document.activeElement))).toBe(false);
  expect((await new AxeBuilder({ page }).include('.aw-incoming').analyze()).violations).toEqual([]);
  await evidence(page, 'incoming-popup-chat');

  await page.waitForTimeout(500); // clicks right after the card appears are ignored
  await popup.getByRole('button', { name: th('workspace:chat.offer.accept') }).click();
  await expect(page.getByRole('log')).toContainText('Do you ship to Chiang Mai?');
  await expect(popup).toHaveCount(0);
});

test('incoming popup: hiding it keeps the offer in the list', async ({ page }) => {
  await open(page);
  const popup = page.getByRole('region', { name: th('workspace:incomingPopup.region') });
  await expect(popup).toBeVisible();
  const composer = page.getByRole('textbox', { name: th('workspace:chat.composer.label') });
  await composer.focus();
  await page.waitForTimeout(500); // clicks right after the card appears are ignored
  await popup.getByRole('button', { name: th('workspace:incomingPopup.hide') }).click();
  await expect(popup).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(page.getByRole('region', { name: th('workspace:chat.offer.region') })).toContainText(
    visitor('G7H8'),
  );
});

test('incoming popup: turned off in the header it stays off after a reload', async ({ page }) => {
  await open(page);
  const popup = page.getByRole('region', { name: th('workspace:incomingPopup.region') });
  const setting = page.getByRole('switch', { name: th('workspace:incomingPopup.setting') });
  await expect(popup).toBeVisible();
  await page.getByText(th('workspace:incomingPopup.setting'), { exact: true }).click();
  await expect(popup).toHaveCount(0);
  await page.reload();
  await expect(setting).not.toBeChecked();
  await expect(page.getByRole('region', { name: th('workspace:chat.offer.region') })).toBeVisible();
  await expect(popup).toHaveCount(0);
});

test('incoming popup: one card at a time, and Alt+Shift+H hides it while typing', async ({
  page,
}) => {
  const server = await open(page);
  server.chats.push(
    chat('44444444-4444-4444-8444-444444444444', 'J9K1', {
      state: 'ASSIGNED',
      answeredAt: null,
      offerExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  );
  const popup = page.getByRole('region', { name: th('workspace:incomingPopup.region') });
  await expect(popup).toContainText(th('workspace:incomingPopup.waiting', { count: 1 }), {
    timeout: 10_000,
  });
  await expect(popup.getByRole('article')).toHaveCount(1);
  await expect(popup).toContainText(visitor('G7H8'));
  const composer = page.getByRole('textbox', { name: th('workspace:chat.composer.label') });
  await composer.fill('One moment');
  await page.keyboard.press('Alt+Shift+KeyH');
  await expect(popup).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('One moment');
});

const choiceList = (patch: Record<string, unknown> = {}) => ({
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

async function endChat(page: Page) {
  await page.getByRole('button', { name: th('workspace:chat.end') }).click();
  await page.getByRole('button', { name: th('workspace:chat.end') }).click();
  await page.getByRole('button', { name: th('workspace:chat.closed.goWrapup') }).click();
  return page.getByRole('article', { name: th('workspace:chat.wrapup.title') });
}

test('AM3 chat close lists the queue results under their categories and saves the picked id', async ({
  page,
}) => {
  const server = await open(page, { dispositions: choiceList() });
  const wrapup = await endChat(page);
  await expect(wrapup.getByRole('group', { name: th('workspace:wrapup.choose') })).toBeVisible();
  await expect(wrapup.getByText('Sales', { exact: true })).toBeVisible();
  await expect(wrapup.getByText('Service', { exact: true })).toBeVisible();
  await expect(wrapup.getByRole('button', { name: th('workspace:wrapup.assisted') })).toHaveCount(
    0,
  );
  await wrapup.getByLabel(th('workspace:wrapup.note')).fill('Called back');
  await expect(wrapup.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeDisabled();
  await wrapup.getByRole('radio', { name: 'TH NO_ANSWER' }).check();
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(
    page.getByText(th('workspace:chat.wrapup.saved', { visitor: visitor('A1B2') })),
  ).toBeVisible();
  expect(server.wrapups).toEqual([
    expect.objectContaining({ id: ROOM, dispositionId: 'd3', note: 'Called back' }),
  ]);
  expect(server.wrapups[0]).not.toHaveProperty('disposition');
});

test('AM3 chat close without the dispositions endpoint keeps the two fixed results and the old body', async ({
  page,
}) => {
  const server = await open(page);
  const wrapup = await endChat(page);
  await wrapup.getByRole('button', { name: th('workspace:wrapup.followUp') }).click();
  await wrapup.getByLabel(th('workspace:wrapup.note')).fill('later');
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(
    page.getByText(th('workspace:chat.wrapup.saved', { visitor: visitor('A1B2') })),
  ).toBeVisible();
  expect(server.wrapups[0]).toMatchObject({ disposition: 'FOLLOW_UP_REQUIRED' });
  expect(server.wrapups[0]).not.toHaveProperty('dispositionId');
});

test('AM3 an optional queue with a default is preselected and saved without choosing', async ({
  page,
}) => {
  const server = await open(page, {
    dispositions: choiceList({ required: false, defaultDispositionId: 'd2' }),
  });
  const wrapup = await endChat(page);
  await expect(wrapup.getByRole('radio', { name: 'TH CALL_BACK' })).toBeChecked();
  await expect(
    wrapup.getByText(th('workspace:wrapup.dispositionDefault', { name: 'TH CALL_BACK' })),
  ).toBeVisible();
  await wrapup.getByLabel(th('workspace:wrapup.note')).fill('ok');
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(
    page.getByText(th('workspace:chat.wrapup.saved', { visitor: visitor('A1B2') })),
  ).toBeVisible();
  expect(server.wrapups[0]).not.toHaveProperty('dispositionId');
  expect(server.wrapups[0]).not.toHaveProperty('disposition');
});

test('AM3 a result disabled meanwhile reloads the list and asks again', async ({ page }) => {
  const server = await open(page, {
    dispositions: choiceList(),
    notOfferedThen: choiceList({ dispositions: choiceList().dispositions.slice(0, 1) }),
  });
  const wrapup = await endChat(page);
  await wrapup.getByLabel(th('workspace:wrapup.note')).fill('x');
  await wrapup.getByRole('radio', { name: 'TH CALL_BACK' }).check();
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(wrapup.getByText(th('workspace:dispositionNotOffered'))).toBeVisible();
  await expect(wrapup.getByRole('radio')).toHaveCount(1);
  await expect(wrapup.getByRole('radio').first()).toBeFocused();
  await expect(
    wrapup.getByRole('group', { name: th('workspace:wrapup.choose') }),
  ).toHaveAccessibleDescription(th('workspace:dispositionNotOffered'));
  await expect(wrapup.getByLabel(th('workspace:wrapup.note'))).toHaveValue('x');
  await wrapup.getByRole('radio', { name: 'TH SOLD' }).check();
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(
    page.getByText(th('workspace:chat.wrapup.saved', { visitor: visitor('A1B2') })),
  ).toBeVisible();
  expect(server.wrapups.map((entry) => entry.dispositionId)).toEqual(['d2', 'd1']);
});

test('AM3 a failed read of the results shows an error with Retry, keeps the note and blocks Save until it loads', async ({
  page,
}) => {
  const server = await open(page, { dispositions: choiceList(), choiceFailures: 1 });
  const wrapup = await endChat(page);
  await expect(wrapup.getByText(th('workspace:wrapup.dispositionLoadFailed'))).toBeVisible();
  await expect(wrapup.getByRole('button', { name: th('workspace:wrapup.assisted') })).toHaveCount(
    0,
  );
  await wrapup.getByLabel(th('workspace:wrapup.note')).fill('kept');
  await expect(wrapup.getByRole('button', { name: th('workspace:wrapup.submit') })).toBeDisabled();
  await wrapup.getByRole('button', { name: th('workspace:wrapup.dispositionRetry') }).click();
  await wrapup.getByRole('radio', { name: 'TH NO_ANSWER' }).check();
  await expect(wrapup.getByLabel(th('workspace:wrapup.note'))).toHaveValue('kept');
  await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
  await expect(
    page.getByText(th('workspace:chat.wrapup.saved', { visitor: visitor('A1B2') })),
  ).toBeVisible();
  expect(server.choiceReads).toBe(2);
  expect(server.wrapups).toHaveLength(1);
});

test('#1331 a chat a bot handed over shows the bot summary and reason above the flow values', async ({
  page,
}) => {
  await open(page, {
    room: {
      flowData: [{ key: 'intent', label: 'Intent', value: 'refund' }],
      flowHandoff: {
        reason: 'refund_over_limit',
        summary:
          'Customer wants a refund of 4,500 baht for order SO-2569-118842; above the bot limit.',
      },
    },
  });
  const flow = page.getByRole('region', { name: th('workspace:chat.flow.title') });
  await expect(flow).toContainText(th('workspace:chat.flow.handoff'));
  await expect(flow).toContainText('above the bot limit');
  await expect(flow).toContainText(th('workspace:chat.flow.handoffReason'));
  await expect(flow).toContainText('refund_over_limit');
  await expect(flow).toContainText('refund');
  await evidence(page, 'workspace-chat-bot-handoff');
});
