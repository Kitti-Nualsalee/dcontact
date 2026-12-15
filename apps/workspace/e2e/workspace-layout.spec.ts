import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import type { Page, WebSocketRoute } from '@playwright/test';
import { th } from './catalog';
import { bothLocales, escapeRegExp } from './locale-match';

/**
 * Agent Workspace in the shell (`ui.shell.v2`) per V3 (mockups/d-contact-agent-workspace-v3.html):
 * work list · current work (call bar + Voice tab) · work panel (summary/details/events/readiness) · tool bar
 * with Voice data from the snapshot only — no placeholder customer panel (Cus360 C5 #795)
 * `D813_EVIDENCE_DIR=<dir>` = save evidence screenshots for the PR
 */
test.use({ locale: 'th-TH', viewport: { width: 1440, height: 900 } });
const durationLabel = th('workspace:layout.duration', { duration: '' }).trim();

type Interaction = Record<string, unknown> | null;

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

async function open(
  page: Page,
  interaction: Interaction,
  agentState = 'AVAILABLE',
  visibleNavigation = navigation,
) {
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ status: 200, json: visibleNavigation }),
  );
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      status: 200,
      json: {
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: agentState,
        },
        interaction,
      },
    }),
  );
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somchai Jaidee')).toBeVisible();
}

const call = (overrides: Record<string, unknown>) => ({
  id: '3f0c6c55-9a3e-4a51-9f53-0d7d1d3b8a21',
  state: 'ACTIVE',
  direction: 'INBOUND',
  version: '7',
  caller: '081-234-5678',
  queue: { id: 'queue-service', name: 'Customer Service' },
  offerExpiresAt: null,
  answeredAt: new Date(Date.now() - 95_000).toISOString(),
  endedAt: null,
  ...overrides,
});

const work = (page: Page) =>
  page.getByRole('region', { name: new RegExp(`^${bothLocales('workspace:layout.work')}$`) });
const current = (page: Page) =>
  page.getByRole('region', { name: new RegExp(`^${bothLocales('workspace:layout.current')}$`) });
const inspector = (page: Page) =>
  page.getByRole('complementary', {
    name: new RegExp(`^${bothLocales('workspace:layout.inspector.label')}$`),
  });
const readiness = (page: Page) =>
  page.getByRole('region', { name: new RegExp(`^${bothLocales('workspace:layout.readiness')}$`) });

async function evidence(page: Page, name: string) {
  const dir = process.env.D813_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

async function expectNoSeriousAxe(page: Page) {
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
}

const chatApp = {
  id: 'internal-chat',
  groupId: 'live',
  labelKey: 'navigation.apps.internalChat',
  hostApp: 'workspace',
  path: '/#chat',
};
const chatNavigation = {
  ...navigation,
  apps: [...navigation.apps, chatApp],
  areas: [
    ...navigation.areas,
    {
      id: chatApp.id,
      labelKey: 'navigation.areas.internal-chat',
      sections: [
        { id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: chatApp.id }] },
      ],
    },
  ],
};

test('internal chat keeps the same phone controls during an active call', async ({ page }) => {
  await page.route('**/api/v1/internal-chat/**', (route) => route.fulfill({ json: [] }));
  await open(page, call({ state: 'ASSIGNED', answeredAt: null }), 'RESERVED', chatNavigation);
  await page.getByRole('button', { name: th('workspace:media.check'), exact: true }).click();
  await page
    .getByRole('region', { name: 'dphone' })
    .getByRole('button', { name: th('dphone:accept'), exact: true })
    .click();

  const chat = page.locator('a[data-area="internal-chat"]');
  await chat.focus();
  await chat.press('Enter');
  await expect(
    page.getByRole('heading', { name: th('workspace:internalChat.title') }),
  ).toBeFocused();
  const callBar = page.getByRole('region', { name: th('workspace:internalChat.call') });
  await callBar.getByRole('button', { name: th('dphone:mute'), exact: true }).click();
  await expect(
    callBar.getByRole('button', { name: th('dphone:unmute'), exact: true }),
  ).toBeVisible();
  await callBar.getByRole('button', { name: th('dphone:hold'), exact: true }).click();
  await expect(
    callBar.getByRole('button', { name: th('dphone:resume'), exact: true }),
  ).toBeVisible();

  await page.locator('a[data-area="workspace"]').click();
  await expect(page.getByRole('button', { name: th('dphone:resume'), exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: th('dphone:unmute'), exact: true })).toBeVisible();

  await chat.click();
  await callBar.getByRole('button', { name: th('dphone:hangup'), exact: true }).click();
  await expect(callBar.getByRole('button', { name: th('dphone:hangup'), exact: true })).toHaveCount(
    0,
  );
});

test('internal chat acknowledges visible messages in the current team room', async ({ page }) => {
  const teamId = '5275b088-286a-4b51-8d5d-24ba9296dd00';
  const received = {
    id: 'f993d0e7-54a1-4619-9c7e-02fbcf200545',
    senderId: '7e126b50-2851-4f30-b5f2-2bcc6317ab54',
    senderName: 'Team member',
    body: 'Please check the shared report.',
    createdAt: '2026-12-03T05:00:00.000Z',
  };
  let unread = 1;
  const teamMessages = [received];
  let acknowledgement: unknown;
  await page.route('**/api/v1/internal-chat/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/teams')) {
      return route.fulfill({ json: [{ id: teamId, displayName: 'Service', unread }] });
    }
    if (path.endsWith(`/teams/${teamId}/read`)) {
      acknowledgement = route.request().postDataJSON();
      unread = 0;
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith(`/teams/${teamId}`)) {
      return route.fulfill({
        json: { actorId: 'agent-1000', messages: teamMessages, before: null },
      });
    }
    return route.fulfill({ json: [] });
  });
  await open(page, null, 'AVAILABLE', chatNavigation);
  await page.locator('a[data-area="internal-chat"]').click();
  const room = page.locator('.internal-chat aside').getByRole('button', { name: /Service/ });
  await expect(room).toContainText(th('workspace:internalChat.unread', { count: 1 }));
  expect(acknowledgement).toBeUndefined();
  await room.click();
  await expect(page.getByText(received.body)).toBeVisible();
  await expect(page.getByText(received.senderName)).toBeVisible();
  await expect
    .poll(() => acknowledgement)
    .toEqual({
      messages: [{ id: received.id, senderId: received.senderId }],
    });
  await expect(room.locator('.internal-chat-unread')).toHaveCount(0, { timeout: 8_000 });
  teamMessages.unshift({
    ...received,
    id: 'f993d0e7-54a1-4619-9c7e-02fbcf200544',
    body: 'This earlier message arrived late.',
  });
  await expect(page.getByText(teamMessages[0]!.body)).toBeVisible({ timeout: 8_000 });
});

test('internal chat refreshes the rail badge outside chat and after reconnecting', async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  let count = 0;
  const change = '{"type":"chat.changed"}';
  await page.route('**/api/v1/internal-chat/unread', (route) => route.fulfill({ json: { count } }));
  await page.routeWebSocket('**/api/v1/internal-chat/socket', (socket) => {
    socket.onMessage((message) => {
      expect(JSON.parse(message.toString())).toEqual({ accessToken: 'e2e-access-token' });
      sockets.push(socket);
      socket.send(change);
    });
  });
  await open(page, null, 'AVAILABLE', chatNavigation);
  const rail = page.locator('a[data-area="internal-chat"]');
  await expect.poll(() => sockets.length).toBe(1);
  count = 2;
  sockets[0]!.send(change);
  await expect(rail).toHaveAccessibleName(
    new RegExp(th('workspace:internalChat.unread', { count: 2 })),
  );
  await expect(page.locator('.internal-chat')).toHaveCount(0);

  count = 1;
  await sockets[0]!.close({ code: 1012 });
  await expect.poll(() => sockets.length).toBe(2);
  await expect(rail).toHaveAccessibleName(
    new RegExp(th('workspace:internalChat.unread', { count: 1 })),
  );
});

test('no work → work list · current work · work panel in left-to-right order, and the work panel opens at readiness', async ({
  page,
}) => {
  await open(page, null);
  await expect(work(page)).toContainText(th('workspace:layout.workEmpty'));
  await expect(current(page)).toContainText(th('workspace:layout.noCurrent'));
  await expect(
    inspector(page).getByRole('tab', { name: th('workspace:layout.inspector.tabs.readiness') }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(
    readiness(page).getByRole('heading', { name: th('workspace:media.title') }),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: new RegExp(bothLocales('workspace:case.customer')) }),
  ).toHaveCount(0);

  const [left, middle, right] = await Promise.all(
    [work(page), current(page), inspector(page)].map((region) => region.boundingBox()),
  );
  expect(left!.x).toBeLessThan(middle!.x);
  expect(middle!.x).toBeLessThan(right!.x);
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-th-idle');
});

test('during a call → the work is in the list and call bar, call time ticks, events show the answered call', async ({
  page,
}) => {
  await open(page, call({}), 'BUSY');
  await expect(work(page).getByRole('listitem')).toContainText('081-234-5678');
  await expect(work(page).getByRole('listitem')).toContainText(
    `${th('workspace:layout.state.ACTIVE')} · Customer Service`,
  );
  await expect(
    work(page).getByRole('tab', { name: th('workspace:layout.list.open', { count: 1 }) }),
  ).toBeVisible();
  await expect(current(page)).toContainText(
    `${th('workspace:layout.direction.INBOUND')} · Customer Service · ${th('workspace:layout.inDphone')}`,
  );
  const timer = current(page).getByRole('timer');
  await expect(timer).toHaveText(new RegExp(`${escapeRegExp(durationLabel)} 0[1-9]:\\d\\d`));
  const first = await timer.textContent();
  await expect(timer).not.toHaveText(first!);

  // no Cus360 capability in the snapshot → only the Voice tab, no empty customer tab
  await expect(current(page).getByRole('tab', { name: 'Voice' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(current(page).getByRole('tab', { name: 'Customer 360' })).toHaveCount(0);
  // opening a new page during a call, audio devices not checked yet → the work panel opens at readiness so they can be checked first
  await expect(
    inspector(page).getByRole('tab', { name: th('workspace:layout.inspector.tabs.readiness') }),
  ).toHaveAttribute('aria-selected', 'true');
  await inspector(page)
    .getByRole('tab', { name: th('workspace:layout.inspector.tabs.details') })
    .click();
  await expect(
    inspector(page).getByRole('heading', { name: th('workspace:authority.title') }),
  ).toBeVisible();
  await inspector(page)
    .getByRole('tab', { name: th('workspace:layout.inspector.tabs.events') })
    .click();
  await expect(
    inspector(page)
      .getByRole('listitem')
      .filter({ hasText: th('workspace:layout.event.answered') }),
  ).toBeVisible();
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-th-call');
});

test('a call from a voice flow shows what the caller entered', async ({ page }) => {
  const flowData = [{ key: 'memberNo', label: 'Member number', value: '5678' }];
  await open(page, call({ flowData }), 'BUSY');
  const gathered = current(page).getByRole('region', { name: th('workspace:chat.flow.title') });
  await expect(gathered).toContainText('Member number');
  await expect(gathered).toContainText('5678');
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-th-call-flow');
});

test('AM2.4 the Agent pauses the recording, and is told to wait until it is confirmed', async ({
  page,
}) => {
  const answers: ((answer: boolean | number) => void)[] = [];
  const asked: string[] = [];
  await page.route('**/api/v1/recordings/interactions/**', async (route) => {
    asked.push(new URL(route.request().url()).pathname.split('/').at(-1)!);
    const answer = await new Promise<boolean | number>((resolve) => answers.push(resolve));
    await route.fulfill(
      typeof answer === 'number'
        ? { status: answer, json: {} }
        : { json: { confirmed: answer, request: answers.length } },
    );
  });
  const answer = async (index: number, value: boolean | number) => {
    await expect.poll(() => answers.length).toBe(index + 1);
    answers[index]!(value);
  };
  await open(page, call({ recording: { paused: false, confirmed: true } }), 'BUSY');
  const control = current(page).getByRole('region', {
    name: th('workspace:recordingControl.title'),
  });
  const text = (key: string) => th(`workspace:recordingControl.${key}`);
  const button = (key: string) => control.getByRole('button', { name: text(key), exact: true });
  const status = control.getByRole('status');
  const alert = control.getByRole('alert');
  await expect(status).toHaveText(text('on'));
  // by keyboard: the focus stays on the button through every answer
  await button('pause').focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText(text('pausing'));
  await evidence(page, 'workspace-th-recording-pausing');
  await answer(0, false);
  await expect(alert).toHaveText(text('unpaused'));
  await expect(button('retryPause')).toBeFocused();
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-th-recording-unconfirmed');
  await page.keyboard.press('Enter');
  await answer(1, true);
  await expect(status).toHaveText(text('paused'));
  await expect(button('resume')).toBeFocused();
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-th-recording-paused');
  // resuming is not confirmed: the Agent can pause at once, without resuming first
  await page.keyboard.press('Enter');
  await answer(2, false);
  await expect(status).toHaveText(text('unresumed'));
  await button('pause').press('Enter');
  await expect(button('pause')).toBeFocused();
  await answer(3, 403);
  await expect(alert).toHaveText(text('refusedPause'));
  await expect(button('retryPause')).toBeFocused();
  expect(asked).toEqual(['pause', 'pause', 'resume', 'pause']);
  // the snapshot never caught up with the first request: it did not replace any answer
  await button('retryPause').press('Enter');
  await answer(4, true);
  await page.waitForTimeout(500);
  await expect(status).toHaveText(text('paused'));
});

test('AM2.4 a late confirmation and a recording that starts late appear by themselves', async ({
  page,
}) => {
  const interaction = call({ recording: { paused: false, started: false, confirmed: false } });
  await open(page, interaction, 'BUSY');
  const control = current(page).getByRole('region', {
    name: th('workspace:recordingControl.title'),
  });
  const status = control.getByRole('status');
  await expect(status).toHaveText(th('workspace:recordingControl.absent'));
  await expect(control.getByRole('button')).toHaveCount(0);
  Object.assign(interaction, { recording: { paused: true, confirmed: false, request: 1 } });
  await expect(control.getByRole('alert')).toHaveText(th('workspace:recordingControl.unpaused'));
  Object.assign(interaction, { recording: { paused: true, confirmed: true, request: 1 } });
  await expect(status).toHaveText(th('workspace:recordingControl.paused'));
});

test('WRAPUP → the work panel opens the summary tab itself, and can switch to view events', async ({
  page,
}) => {
  const endedAt = Date.now() - 5_000;
  await open(
    page,
    call({
      state: 'WRAPUP',
      answeredAt: new Date(endedAt - 90_000).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
    }),
    'ACW',
  );
  const tab = inspector(page).getByRole('tab', {
    name: th('workspace:layout.inspector.tabs.wrapup'),
  });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(
    inspector(page).getByRole('heading', { name: th('workspace:wrapup.title') }),
  ).toBeVisible();
  await expect(current(page).getByRole('timer')).toHaveText(
    new RegExp(`${escapeRegExp(durationLabel)} 01:3\\d`),
  );
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-th-wrapup');

  await inspector(page)
    .getByRole('tab', { name: th('workspace:layout.inspector.tabs.events') })
    .click();
  await expect(
    inspector(page)
      .getByRole('listitem')
      .filter({ hasText: th('workspace:layout.event.ended') }),
  ).toBeVisible();
  await work(page)
    .getByRole('tab', { name: th('workspace:layout.list.closed', { count: 0 }) })
    .click();
  await expect(work(page)).toContainText(th('workspace:layout.list.closedEmpty'));
});

test('EN → text in every panel changes with the language without a reload', async ({ page }) => {
  await open(page, call({}), 'BUSY');
  const before = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole('button', { name: 'English' }).click();
  await expect(work(page).getByRole('heading', { name: 'My work' })).toBeVisible();
  await expect(current(page)).toContainText('Inbound · Customer Service · Call controls in dphone');
  await expect(current(page).getByRole('timer')).toHaveText(/Call time \d\d:\d\d/);
  await inspector(page).getByRole('tab', { name: 'Readiness' }).click();
  await expect(
    readiness(page).getByRole('heading', { name: 'Prepare audio device' }),
  ).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(before);
  await expectNoSeriousAxe(page);
  await evidence(page, 'workspace-en-call');
});

test('close/open the work panel from the tool bar, and resize the list with the keyboard', async ({
  page,
}) => {
  await open(page, call({}), 'BUSY');
  const tools = page.getByRole('toolbar', { name: th('workspace:layout.utility') });
  await tools.getByRole('button', { name: th('workspace:layout.inspector.close') }).click();
  await expect(inspector(page)).toHaveCount(0);
  await tools.getByRole('button', { name: th('workspace:layout.inspector.tabs.events') }).click();
  await expect(
    inspector(page).getByRole('tab', { name: th('workspace:layout.inspector.tabs.events') }),
  ).toHaveAttribute('aria-selected', 'true');

  const separator = page.getByRole('separator', { name: th('workspace:layout.resize.list') });
  const before = (await work(page).boundingBox())!.width;
  await separator.focus();
  await page.keyboard.press('ArrowRight');
  await expect(separator).toHaveAttribute('aria-valuenow', '276');
  expect((await work(page).boundingBox())!.width).toBeGreaterThan(before);
  await separator.dblclick();
  await expect(separator).toHaveAttribute('aria-valuenow', '260');
});

test('screens narrower than 1200px → panels stack top to bottom', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await open(page, call({}), 'BUSY');
  const [left, middle, right] = await Promise.all(
    [work(page), current(page), inspector(page)].map((region) => region.boundingBox()),
  );
  expect(middle!.x).toBe(left!.x);
  expect(right!.x).toBe(left!.x);
  expect(left!.y).toBeLessThan(middle!.y);
  expect(middle!.y).toBeLessThan(right!.y);
  await expect(page.getByRole('separator')).toHaveCount(0);
});

test('internal chat keeps a document draft and enables download after scanning', async ({
  page,
}) => {
  const person = { id: 'agent-peer', displayName: 'Document Peer' };
  const file = { id: 'file-1', fileName: 'guide.txt', sizeBytes: 8, state: 'PENDING_SCAN' };
  const pathToDownload = '/api/v1/internal-chat/attachments/file-1/download';
  let message: Record<string, unknown> | undefined;
  await page.route('**/api/v1/internal-chat/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/unread'))
      return route.fulfill({ json: { count: 0, attachments: true } });
    if (url.pathname.endsWith('/conversations')) return route.fulfill({ json: [person] });
    if (url.pathname.endsWith('/attachments/direct/agent-peer')) {
      expect(request.headers()['x-chat-file-name']).toBe(file.fileName);
      expect(request.postData()).toBe('contents');
      return route.fulfill({ json: file });
    }
    if (url.pathname.endsWith('/conversations/agent-peer')) {
      if (request.method() === 'POST') {
        const payload = request.postDataJSON();
        expect(payload).toMatchObject({ body: 'Document attached', attachments: [file.id] });
        message = {
          id: payload.id,
          body: payload.body,
          senderId: 'agent-1000',
          createdAt: new Date().toISOString(),
          attachments: [file],
        };
      }
      return route.fulfill({
        json: { actorId: 'agent-1000', messages: message ? [message] : [], before: null },
      });
    }
    if (url.pathname.endsWith('/grant'))
      return route.fulfill({ json: { url: new URL(pathToDownload, url).href } });
    if (url.pathname === pathToDownload)
      return route.fulfill({ contentType: 'application/octet-stream', body: 'contents' });
    return route.fulfill({ json: [] });
  });
  await open(page, null, 'AVAILABLE', chatNavigation);
  await page.locator('a[data-area="internal-chat"]').click();
  await page.getByRole('button', { name: person.displayName }).click();
  const attach = page.getByRole('button', { name: th('workspace:internalChat.attach') });
  const chooser = page.waitForEvent('filechooser');
  await attach.click();
  await (
    await chooser
  ).setFiles({
    name: file.fileName,
    mimeType: 'text/plain',
    buffer: Buffer.from('contents'),
  });
  await page
    .getByLabel(th('workspace:internalChat.message'), { exact: true })
    .fill('Document attached');
  await expect(page.getByText(file.fileName)).toBeVisible();
  await page.getByRole('button', { name: th('workspace:internalChat.send'), exact: true }).click();
  await expect(page.getByText(th('workspace:internalChat.scanPending'))).toBeVisible();
  const download = page.getByRole('button', {
    name: th('workspace:internalChat.downloadFile', { name: file.fileName }),
  });
  await expect(download).toHaveCount(0);
  file.state = 'READY';
  await expect(download).toBeVisible({ timeout: 8_000 });
  const downloaded = page.waitForEvent('download');
  await download.click();
  expect((await downloaded).suggestedFilename()).toBe(file.fileName);
});

for (const kind of ['image', 'pdf'] as const) {
  test(`internal chat previews a scanned ${kind} without covering the page`, async ({ page }) => {
    const person = { id: 'agent-peer', displayName: 'Preview Peer' };
    const isImage = kind === 'image';
    const file = {
      id: 'file-1',
      fileName: isImage ? 'floor-plan.png' : 'floor-plan.pdf',
      contentType: isImage ? 'image/png' : 'application/pdf',
      sizeBytes: 68,
      state: 'READY',
    };
    const office = { ...file, id: 'file-2', fileName: 'plan.heic', contentType: 'image/heic' };
    const body = isImage
      ? Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64',
        )
      : Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');
    const sentAt = Date.now();
    let failing = true;
    const later: Record<string, unknown>[] = [];
    await page.route('**/api/v1/internal-chat/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/unread'))
        return route.fulfill({ json: { count: 0, attachments: true } });
      if (url.pathname.endsWith('/conversations')) return route.fulfill({ json: [person] });
      if (url.pathname.endsWith('/conversations/agent-peer'))
        return route.fulfill({
          json: {
            actorId: 'agent-1000',
            before: null,
            messages: [
              {
                id: 'm1',
                body: 'See the plan',
                senderId: 'agent-1000',
                createdAt: new Date(sentAt).toISOString(),
                attachments: [file, office],
              },
              ...later,
            ],
          },
        });
      if (url.pathname.endsWith('/grant')) {
        expect(url.searchParams.get('purpose')).toBe('preview');
        if (failing) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          json: { url: new URL('/api/v1/internal-chat/attachments/file-1/download', url).href },
        });
      }
      if (url.pathname.endsWith('/download'))
        return route.fulfill({ contentType: 'application/octet-stream', body });
      return route.fulfill({ json: [] });
    });
    // headless Chromium has no PDF viewer; the app hides the preview without one
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'pdfViewerEnabled', { get: () => true }),
    );
    const refused: string[] = [];
    page.on('console', (entry) => {
      if (/refused|content security policy/i.test(entry.text())) refused.push(entry.text());
    });
    await open(page, null, 'AVAILABLE', chatNavigation);
    await page.locator('a[data-area="internal-chat"]').click();
    await page.getByRole('button', { name: person.displayName }).click();
    const named = (key: string, name: string) =>
      page.getByRole('button', { name: th(key, { name }), exact: true });
    await expect(named('workspace:internalChat.downloadFile', office.fileName)).toBeVisible();
    await expect(named('workspace:internalChat.previewFile', office.fileName)).toHaveCount(0);
    await named('workspace:internalChat.previewFile', file.fileName).click();
    await expect(
      page.getByText(th('workspace:internalChat.previewFailed', { name: file.fileName })),
    ).toBeVisible();
    await expect(
      page
        .locator('.internal-chat-preview')
        .getByRole('button', { name: th('workspace:internalChat.retry') }),
    ).toBeInViewport({ ratio: 0.99 });
    failing = false;
    await page
      .locator('.internal-chat-preview')
      .getByRole('button', { name: th('workspace:internalChat.retry') })
      .click();
    const shown = page.locator(
      isImage ? 'img.internal-chat-preview-image' : 'iframe.internal-chat-preview-document',
    );
    await expect(shown).toBeVisible();
    // the preview and the button that hides it fit in the message pane together
    await expect(shown).toBeInViewport({ ratio: 0.99 });
    await expect(named('workspace:internalChat.hidePreviewFile', file.fileName)).toBeInViewport({
      ratio: 0.99,
    });
    await expect(shown).toHaveAttribute('src', /^blob:/);
    if (isImage)
      await expect
        .poll(() => shown.evaluate((image) => (image as HTMLImageElement).naturalWidth))
        .toBe(1);
    const type = await shown.evaluate(async (element) => {
      const response = await fetch((element as HTMLImageElement).src);
      return response.headers.get('content-type');
    });
    expect(type).toBe(file.contentType);
    expect(refused).toEqual([]);
    await named('workspace:internalChat.hidePreviewFile', file.fileName).click();
    await expect(shown).toHaveCount(0);
    // with the preview closed, the conversation follows new messages again
    for (let index = 0; index < 20; index += 1)
      later.push({
        id: `later-${index}`,
        body: `Later message ${index}`,
        senderId: 'agent-1000',
        createdAt: new Date(sentAt + 1 + index).toISOString(),
      });
    await expect(page.getByText('Later message 19')).toBeInViewport({ timeout: 8_000 });
  });
}
