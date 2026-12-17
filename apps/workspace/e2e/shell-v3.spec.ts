import { expect, test } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { th } from './catalog';
import { thRegExp } from './locale-match';
import { bothLocales } from './locale-match';

/**
 * #1158 U2 (ADR-041): with `ui.shell.v3` the Workspace navigates by hash routes (`#/work`, `#/chat`, `#/team/live`)
 * in the same document; the live work stays mounted under every route
 */
test.use({ locale: 'th-TH' });

const app = (id: string, labelKey: string, path: string) => ({
  id,
  groupId: 'live',
  labelKey,
  hostApp: 'workspace',
  path,
});
const area = (id: string, appId: string) => ({
  id,
  labelKey: `navigation.areas.${id}`,
  sections: [{ id: 'work', labelKey: 'navigation.sections.work', items: [{ appId }] }],
});

function navigation(features: { shellV2: boolean; shellV3: boolean }) {
  return {
    groups: [{ id: 'live', labelKey: 'navigation.groups.live' }],
    apps: [
      app('agent-workspace', 'navigation.apps.agentWorkspace', '/'),
      app('internal-chat', 'navigation.apps.internalChat', '/#chat'),
      app('supervisor-workspace', 'navigation.apps.supervisorWorkspace', '/?view=supervisor'),
    ],
    areas: [
      area('workspace', 'agent-workspace'),
      area('internal-chat', 'internal-chat'),
      area('supervisor', 'supervisor-workspace'),
    ],
    workspaceRail: [
      { id: 'work', labelKey: 'navigation.rail.work', items: [{ appId: 'agent-workspace' }] },
      { id: 'chat', labelKey: 'navigation.rail.chat', items: [{ appId: 'internal-chat' }] },
      {
        id: 'team',
        labelKey: 'navigation.rail.team',
        items: [{ appId: 'supervisor-workspace' }],
      },
    ],
    pins: { appIds: [], source: 'SYSTEM', revision: 0 },
    limits: { maxPins: 15 },
    features,
  };
}

async function mockApis(page: Page, features: { shellV2: boolean; shellV3: boolean }) {
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ status: 200, json: navigation(features) }),
  );
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      status: 200,
      json: {
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'AVAILABLE',
        },
        interaction: null,
      },
    }),
  );
  await page.route('**/api/v1/workspace/supervisor/snapshot', (route) =>
    route.fulfill({ json: { sequence: 1, agents: [], queues: [], interactions: [], audit: [] } }),
  );
}

const rail = (page: Page) =>
  page.getByRole('navigation', { name: new RegExp(bothLocales('ui:shell.mainNav')) });

test('#1158 U2 v3: rail links write routes, the live work stays mounted and the document is never replaced', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const liveWork = page.getByRole('heading', { name: 'Agent Workspace', exact: true });
  await expect(liveWork).toBeVisible();
  const handle = await liveWork.elementHandle();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.chat') })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#\/chat$/);
  await expect(liveWork).toBeHidden();

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.team') })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo&view=supervisor#\/team\/live$/);

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.work') })
    .click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#\/work$/);
  await expect(liveWork).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/#\/team\/live$/);
  await page.goBack();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(liveWork).toBeHidden();

  expect(await handle!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
});

test('#1158 U2 v3: links from before (#chat, ?view=supervisor) still open the right place', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.goto('/?authHarness=1&tenant=demo#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();

  await page.goto('/?authHarness=1&tenant=demo&view=supervisor');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeVisible();
  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.chat') })
    .click();
  // a panel opens over the view the user is on
  await expect(page).toHaveURL(/view=supervisor#\/chat$/);
  await expect(page.getByRole('heading', { name: 'Supervisor Workspace' })).toBeHidden();
});

test('#1158 U2 flags off: the old screen, no rail and no route is written', async ({ page }) => {
  await mockApis(page, { shellV2: false, shellV3: false });
  await page.goto('/?tenant=demo');
  await expect(page.getByText('Somchai Jaidee')).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\?tenant=demo$/);
});

test('#1158 U2 v3: the tier-2 menu follows the rail, folds and remembers it; More opens in place', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    body.apps.push({
      id: 'journeys',
      groupId: 'live',
      labelKey: 'navigation.apps.journeys',
      hostApp: 'console',
      path: '/?view=journeys',
    });
    body.workspaceRail.push({
      id: 'more',
      labelKey: 'navigation.rail.more',
      items: [{ appId: 'journeys' }],
    });
    return route.fulfill({ status: 200, json: body });
  });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const menu = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.work') });
  await expect(
    menu.getByRole('link', { name: thRegExp('common:navigation.apps.agentWorkspace') }),
  ).toHaveAttribute('aria-current', 'page');

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.more') })
    .click();
  const more = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.more') });
  await expect(
    more.getByRole('link', { name: thRegExp('common:navigation.apps.journeys') }),
  ).toHaveAttribute('target', /^dcontact-console\|/);
  // More does not leave the page: the live work is still the page under it
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo$/);
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
  // Esc leaves More for the menu of the page in view; reopen it for the fold check
  await page.keyboard.press('Escape');
  await expect(more).toHaveCount(0);
  await page.getByRole('link', { name: thRegExp('common:navigation.rail.more') }).click();

  await more.getByRole('button', { name: th('ui:shell.collapseMenu') }).click();
  await expect(more.getByRole('button', { name: th('ui:shell.expandMenu') })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  expect(await page.evaluate(() => localStorage.getItem('dcontact.workspace.menu'))).toBe(
    'collapsed',
  );
});

test('#1187 U7.1 v3: the top bar and More lead to the management center by its own area names; without a page to manage there is no link', async ({
  page,
}) => {
  let manager = true;
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    const consoleApp = (id: string, labelKey: string) => {
      body.apps.push({
        id,
        groupId: 'settings',
        labelKey,
        hostApp: 'console',
        path: `/?view=${id}`,
      });
    };
    consoleApp('home', 'navigation.apps.home');
    const managementAreas: ReturnType<typeof area>[] = [];
    if (manager) {
      managementAreas.push(area('home', 'home'));
      consoleApp('tenant-people', 'navigation.apps.tenantPeople');
      managementAreas.push(area('people', 'tenant-people'));
      body.workspaceRail.push({
        id: 'more',
        labelKey: 'navigation.rail.more',
        items: [{ appId: 'tenant-people' }],
      });
    }
    return route.fulfill({ status: 200, json: { ...body, managementAreas } });
  });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const center = page
    .getByRole('banner')
    .getByRole('link', { name: thRegExp('common:shell.managementCenter') });
  await expect(center).toHaveAttribute('target', /^dcontact-console\|/);
  await expect(center).toHaveAttribute('href', /view=home/);

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.more') })
    .click();
  const more = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.more') });
  const people = more.getByRole('link', { name: thRegExp('common:navigation.areas.people') });
  await expect(people).toHaveAttribute('target', /^dcontact-console\|/);
  await expect(people).toHaveAttribute('href', /view=tenant-people/);

  manager = false;
  await page.reload();
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(rail(page)).toBeVisible();
  await expect(center).toHaveCount(0);
});

test('#1187 U7.2 v3: the keyboard opens any page of the menus; Back and Forward never leave the document', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(rail(page)).toBeVisible();
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  const back = page.getByRole('button', { name: th('ui:shell.back'), exact: true });
  await expect(back).toHaveAttribute('aria-disabled', 'true');

  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('combobox', { name: th('ui:menuSearch.title') });
  await expect(search).toBeFocused();
  // arrows move through the list and wrap
  const selected = page.locator('[role="option"][aria-selected="true"]');
  const first = await selected.getAttribute('id');
  await page.keyboard.press('ArrowUp');
  expect(await selected.getAttribute('id')).not.toBe(first);
  await page.keyboard.press('ArrowDown');
  expect(await selected.getAttribute('id')).toBe(first);
  await search.fill(th('common:navigation.apps.supervisorWorkspace'));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/view=supervisor#\/team\/live$/);
  // the keyboard continues at the new page's heading, not at the top of the document
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();

  await page.keyboard.press('ControlOrMeta+k');
  await search.fill(th('common:navigation.apps.internalChat'));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/chat$/);

  await back.click();
  await expect(page).toHaveURL(/#\/team\/live$/);
  await back.click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo$/);
  // the first page of this document: one more step back would drop a call
  await expect(back).toHaveAttribute('aria-disabled', 'true');
  await back.click({ force: true });
  await page.getByRole('button', { name: th('ui:shell.forward'), exact: true }).click();
  await expect(page).toHaveURL(/#\/team\/live$/);
  expect(await page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument)).toBe(true);
});

test('#1158 U2 v3: callbacks are a menu page with its due count, the status sits at the bottom of the menu, and the menu folds at 1280 during a call', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockApis(page, { shellV2: false, shellV3: true });
  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1, agentCallbacksV1: 1, agentStatusV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'BUSY',
          stateSince: soon(-2),
          reasonCode: null,
          changedBy: 'SYSTEM',
          afterWork: { state: 'AVAILABLE' },
        },
        interaction: {
          id: '44444444-4444-4444-8444-444444444444',
          state: 'ACTIVE',
          direction: 'INBOUND',
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '7',
          caller: '1201',
          callback: false,
          queue: { id: 'queue-1', name: 'Customer care' },
          offerExpiresAt: null,
          answeredAt: soon(-2),
          endedAt: null,
        },
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/not-ready-reasons', (route) =>
    route.fulfill({ json: { reasons: [] } }),
  );
  await page.route('**/api/v1/workspace/agent/callbacks', (route) =>
    route.fulfill({
      json: {
        serverTime: new Date().toISOString(),
        items: ['cb-1', 'cb-2'].map((id) => ({
          id,
          version: 1,
          state: 'SCHEDULED',
          contactId: `contact-${id}`,
          contactName: `Customer ${id}`,
          number: '1202',
          customerVisible: true,
          note: null,
          requestedFor: soon(-5),
          expiresAt: soon(24 * 60),
          due: true,
          team: false,
          mine: true,
          createdByName: 'Somying Jaidee',
          lastReasonCode: null,
          attemptCount: 0,
        })),
      },
    }),
  );
  await page.goto('/?tenant=demo');
  const menu = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.work') });
  const callbacksItem = menu.getByRole('link', {
    name: thRegExp('workspace:layout.list.callbacksTab'),
  });
  await expect(callbacksItem).toContainText('2');
  // no tab for it in the work list any more
  const workTabs = page.getByRole('tablist', { name: th('workspace:layout.list.label') });
  await expect(
    workTabs.getByRole('tab', { name: thRegExp('workspace:layout.list.callbacksTab') }),
  ).toHaveCount(0);
  // no choice made yet + a call in hand at 1280 → the menu is folded
  await expect(menu.getByRole('button', { name: th('ui:shell.expandMenu') })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  // folded, the menu still tells the state (dot + name), the due count and the device test by name
  await expect(menu.getByTitle(new RegExp(`^${th('workspace:agentState.BUSY')}`))).toBeVisible();
  await expect(menu.getByText('2', { exact: true })).toBeVisible();
  await expect(
    menu.getByRole('button', { name: thRegExp('workspace:deviceTest.button') }),
  ).toBeVisible();
  // unfolded, the status choice is in the menu, out of the live work's header
  await menu.getByRole('button', { name: th('ui:shell.expandMenu') }).click();
  await expect(
    menu.getByRole('status').filter({ hasText: th('workspace:agentState.BUSY') }),
  ).toBeVisible();

  // a reload on the page keeps the page, even while the call in hand loads
  await page.goto('/?tenant=demo#/work/callbacks');
  await expect(page.getByText('Customer cb-1')).toBeVisible();
  await expect(page).toHaveURL(/#\/work\/callbacks$/);
  await page.goto('/?tenant=demo');

  await callbacksItem.click();
  // the list's heading names this page, so it takes the focus (the h1 stays the Workspace's)
  await expect(
    page.getByRole('heading', { name: th('workspace:layout.list.callbacksTab'), level: 2 }),
  ).toBeFocused();
  await expect(page).toHaveURL(/\?tenant=demo#\/work\/callbacks$/);
  await expect(
    page.getByRole('heading', { name: th('workspace:layout.list.callbacksTab'), level: 2 }),
  ).toBeVisible();
  // the trail ends at the page in view
  await expect(page.getByRole('navigation', { name: th('ui:shell.breadcrumb') })).toContainText(
    th('workspace:layout.list.callbacksTab'),
  );
  await expect(page.getByText('Customer cb-1')).toBeVisible();

  await menu.getByRole('link', { name: thRegExp('common:navigation.apps.agentWorkspace') }).click();
  await expect(page).toHaveURL(/\?tenant=demo#\/work$/);
  await expect(workTabs).toBeVisible();
  await expect(page.getByText('Customer cb-1')).toBeHidden();
});

/** #1158 U3: a device-hub Workspace on the v3 shell with one online desktop D-Phone and one offline phone */
async function mockDeviceHub(page: Page) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await mockApis(page, { shellV2: false, shellV3: true });
  const server = {
    state: 'OFFLINE',
    // as on the real server: the last release left the Agent OFFLINE by the system, at a stable time
    changedBy: 'SYSTEM',
    stateSince: new Date(Date.now() - 60_000).toISOString(),
    attachedDeviceId: null as string | null,
    desktopOnline: true,
    phoneOnline: false,
    phoneRevoked: false,
    deviceLimit: 10,
    attaches: [] as unknown[],
    availability: [] as unknown[],
    interaction: null as unknown,
  };
  const devices = () => {
    const desk = {
      deviceId: 'desk-1',
      kind: 'desktop',
      label: 'Office PC',
      appVersion: '1.0.0',
      online: server.desktopOnline,
      attached: server.attachedDeviceId === 'desk-1',
      lastSeenAt: new Date().toISOString(),
      status:
        server.attachedDeviceId === 'desk-1' && server.desktopOnline
          ? { sip: 'REGISTERED', microphone: 'READY', call: 'IDLE', muted: false }
          : null,
    };
    const phone = {
      ...desk,
      deviceId: 'phone-1',
      kind: 'mobile',
      label: 'Pixel',
      online: server.phoneOnline,
      attached: server.attachedDeviceId === 'phone-1',
      status:
        server.attachedDeviceId === 'phone-1'
          ? { sip: 'REGISTERED', microphone: 'READY', call: 'IDLE', muted: false }
          : null,
    };
    return {
      devices: server.phoneRevoked ? [desk] : [desk, phone],
      deviceLimit: server.deviceLimit,
      attachedDeviceId: server.attachedDeviceId,
      leaseId: null,
      simulatorEnabled: false,
    };
  };
  await page.route('**/api/v1/workspace/agent/voice-devices', (route) =>
    route.fulfill({ json: devices() }),
  );
  await page.route('**/api/v1/workspace/agent/voice-devices/phone-1/revoke', async (route) => {
    server.phoneRevoked = true;
    await route.fulfill({ json: { revoked: true } });
  });
  await page.route('**/api/v1/workspace/agent/voice-devices/active', async (route) => {
    const body = route.request().postDataJSON() as { deviceId: string };
    server.attaches.push(body);
    server.attachedDeviceId = body.deviceId;
    await route.fulfill({ status: 204 });
  });
  await page.route('**/api/v1/workspace/agent/not-ready-reasons', (route) =>
    route.fulfill({
      json: { reasons: [{ code: 'BACK_OFFICE', labelTh: 'งานหลังบ้าน', labelEn: 'Back office' }] }, // allow-thai: test data
    }),
  );
  await page.route('**/api/v1/workspace/agent/availability', async (route) => {
    const body = route.request().postDataJSON() as { state: string };
    server.availability.push(body);
    server.state = body.state;
    server.changedBy = 'AGENT';
    server.stateSince = new Date().toISOString();
    await route.fulfill({ json: body });
  });
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1, agentStatusV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: server.state,
          stateSince: server.stateSince,
          reasonCode: null,
          changedBy: server.changedBy,
          afterWork: { state: 'AVAILABLE' },
        },
        interaction: server.interaction,
      },
    }),
  );
  return server;
}

const startPage = (page: Page) =>
  page.getByRole('region', {
    name: th('workspace:agentStatus.gate.title', { name: 'Somchai Jaidee' }),
  });
const workMenu = (page: Page) =>
  page.getByRole('navigation', { name: thRegExp('common:navigation.rail.work') });

test('#1158 U3 v3 device hub: the start page picks the ringing device, attaches it and opens for calls', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');

  const start = page.getByRole('region', {
    name: th('workspace:agentStatus.gate.title', { name: 'Somchai Jaidee' }),
  });
  const devicesRow = start.getByRole('group', {
    name: th('workspace:agentStatus.gate.devices.legend'),
  });
  // the only online device is preselected; an offline one cannot be chosen
  await expect(devicesRow.getByRole('radio', { name: /Office PC/ })).toBeChecked();
  await expect(devicesRow.getByRole('radio', { name: /Pixel/ })).toBeDisabled();

  // the rail stays usable before starting, and other pages say work has not started
  const menu = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.work') });
  await expect(
    menu.getByRole('status').filter({ hasText: th('workspace:agentStatus.notStarted') }),
  ).toBeVisible();

  await start.getByRole('button', { name: th('workspace:agentStatus.gate.enter') }).click();
  await expect(start).toBeHidden();
  expect(server.attaches).toEqual([{ deviceId: 'desk-1', expectedDeviceId: null }]);
  expect(server.availability).toEqual([{ state: 'AVAILABLE' }]);
  await expect(
    menu.getByRole('button', { name: thRegExp('workspace:agentStatus.selectorLabel') }),
  ).toBeVisible();
});

test('#1158 U3 v3: End work goes Offline, gives the lease back and returns to the start page', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  const released: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'DELETE' && request.url().includes('/api/v1/me/work-session'))
      released.push(request.url());
  });
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();

  await workMenu(page)
    .getByRole('button', { name: th('workspace:agentStatus.endWork') })
    .click();
  await expect(startPage(page)).toBeVisible();
  expect(server.availability.at(-1)).toEqual({ state: 'OFFLINE' });
  expect(released).toHaveLength(1);
  // the server drops the device with the released lease
  server.attachedDeviceId = null;
  // a lease this page gave back is not "work is taken elsewhere"
  await expect(page.getByRole('heading', { name: th('workspace:lease.freeTitle') })).toHaveCount(0);

  // starting again takes the lease back and attaches the device to the new lease
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();
  expect(server.availability.at(-1)).toEqual({ state: 'AVAILABLE' });
  expect(server.attaches).toHaveLength(2);
});

test('#1158 U3 v3: a reload while Ready starts again by itself, without the start page', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();
  expect(server.availability).toEqual([{ state: 'AVAILABLE' }]);

  // closing the page releases the lease, so the server puts the Agent Offline and forgets the device
  server.state = 'OFFLINE';
  server.attachedDeviceId = null;
  await page.reload();
  // the release of the old lease may not have reached the server: the tab takes its own lease back first
  await expect.poll(() => server.availability.length, { timeout: 15_000 }).toBe(2);
  expect(server.availability.at(-1)).toEqual({ state: 'AVAILABLE' });
  await expect(startPage(page)).toHaveCount(0);
  expect(server.attaches.at(-1)).toEqual({ deviceId: 'desk-1', expectedDeviceId: null });
});

test('#1158 U3 v3: the softphone row follows every page, opens the device panel and warns when the device drops', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();

  const row = page.getByRole('button', { name: new RegExp(th('dphone:deviceHub.softphone')) });
  await expect(row).toContainText('Office PC');
  await expect(row).toContainText(th('dphone:deviceHub.rowState.READY'));

  // on the chat page the row is still there and opens the same panel
  await page.getByRole('link', { name: thRegExp('common:navigation.rail.chat') }).click();
  await expect(page).toHaveURL(/#\/chat$/);
  await row.click();
  const panel = page.getByRole('dialog', { name: th('dphone:deviceHub.panelTitle') });
  await expect(panel.getByRole('list', { name: th('dphone:deviceHub.listLabel') })).toContainText(
    'Pixel',
  );
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  // the attached device goes offline while idle: a warning with the way to another device
  await page.getByRole('link', { name: thRegExp('common:navigation.rail.work') }).click();
  server.desktopOnline = false;
  await expect(
    page.getByRole('alert').filter({ hasText: th('dphone:deviceHub.offlineBanner') }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(row).toContainText(th('dphone:deviceHub.rowState.NOT_READY'));
});

test('a full device list says so, shows when an offline device was last used, and clears after a revoke', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  server.deviceLimit = 2;
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await page.getByRole('button', { name: new RegExp(th('dphone:deviceHub.softphone')) }).click();
  const panel = page.getByRole('dialog', { name: th('dphone:deviceHub.panelTitle') });
  const full = panel.getByText(th('dphone:deviceHub.full', { limit: 2 }));
  await expect(full).toBeVisible();
  const phone = panel.getByRole('listitem').filter({ hasText: 'Pixel' });
  await expect(phone).toContainText(thRegExp('dphone:deviceHub.lastSeen', { when: '' }));
  await expect(panel.getByRole('listitem').filter({ hasText: 'Office PC' })).not.toContainText(
    thRegExp('dphone:deviceHub.lastSeen', { when: '' }),
  );
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/full.png` });

  await phone.getByRole('button', { name: th('dphone:deviceHub.revoke') }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: th('dphone:deviceHub.revokeConfirm') })
    .click();
  await expect(phone).toHaveCount(0);
  await expect(full).toHaveCount(0);
});

test('#1158 U3 v3: a reload on the start page takes its own lease back instead of saying work is elsewhere', async ({
  page,
}) => {
  await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await expect(startPage(page)).toBeVisible();
  // the start page holds the lease from the moment it opens
  await expect(page.getByRole('status', { name: th('workspace:status.owner') })).toHaveText(
    th('workspace:lease.chip.held'),
  );
  await page.reload();
  await expect(startPage(page)).toBeVisible();
  await expect(
    startPage(page).getByRole('button', { name: th('workspace:agentStatus.gate.enter') }),
  ).toBeEnabled();
  await expect(page.getByRole('heading', { name: th('workspace:lease.heldTitle') })).toHaveCount(0);
});

test('#1158 U3 v3: a device switched in the softphone panel stays when the status changes', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();
  // the server moves the attachment to the phone (a switch from the panel or another screen)
  server.phoneOnline = true;
  server.attachedDeviceId = 'phone-1';
  await page.getByRole('button', { name: thRegExp('workspace:agentStatus.selectorLabel') }).click();
  await page.getByRole('option', { name: /งานหลังบ้าน/ }).click(); // allow-thai: test data
  await expect.poll(() => server.availability.length).toBe(2);
  expect(server.availability.at(-1)).toMatchObject({ state: 'BREAK', reasonCode: 'BACK_OFFICE' });
  expect(server.attaches).toEqual([{ deviceId: 'desk-1', expectedDeviceId: null }]);
});

test('#1158 U3 v3: during a call the softphone row opens the D-Phone panel beside the call, not a dialog', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();
  server.state = 'BUSY';
  server.interaction = {
    id: '55555555-5555-4555-8555-555555555555',
    state: 'ACTIVE',
    direction: 'INBOUND',
    voiceWrapupPolicy: 'VOICE_NOTE_V1',
    version: '3',
    caller: '0810000004',
    callback: false,
    queue: { id: 'queue-1', name: 'Customer care' },
    offerExpiresAt: null,
    answeredAt: new Date().toISOString(),
    endedAt: null,
  };
  await page.reload();
  await expect(page.locator('.aw-v3-context > .aw-call-caller')).toHaveText('0810000004');
  await page.locator('.aw-softphone-row').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('article', { name: th('dphone:deviceHub.title') })).toBeVisible();
  await expect(page.getByText(th('dphone:deviceHub.switchAfterWork'))).toBeVisible();
});

test('#1187 a call that ends while D-Phone is away leaves the screen by itself', async ({
  page,
}) => {
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();
  server.state = 'BUSY';
  const call = {
    id: '55555555-5555-4555-8555-555555555555',
    state: 'ACTIVE',
    direction: 'INBOUND',
    voiceWrapupPolicy: 'VOICE_NOTE_V1',
    version: '3',
    caller: '0810000004',
    callback: false,
    queue: { id: 'queue-1', name: 'Customer care' },
    offerExpiresAt: null,
    answeredAt: new Date().toISOString(),
    endedAt: null as string | null,
  };
  server.interaction = call;
  server.desktopOnline = false;
  await page.reload();
  const active = page.getByText(th('workspace:layout.state.ACTIVE'), { exact: true });
  await expect(active.first()).toBeVisible();

  // D-Phone stays away, so no device event tells the page that the call is over
  server.interaction = {
    ...call,
    state: 'WRAPUP',
    version: '4',
    endedAt: new Date().toISOString(),
  };
  await expect(active).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole('heading', { name: th('workspace:wrapup.title') })).toBeVisible();
});

test('#1158 U3 v3: when nobody holds the work the start page has one start button, which takes the lease', async ({
  page,
}) => {
  // another Workspace tab of this browser leads, so this one does not take the lease by itself
  await page.addInitScript(() =>
    window.localStorage.setItem(
      'dcontact.workspace.leader',
      JSON.stringify({ tabId: 'other-tab', heartbeatAt: Date.now() + 600_000 }),
    ),
  );
  const server = await mockDeviceHub(page);
  await page.goto('/?tenant=demo&phoneControl=device-hub');
  await expect(startPage(page)).toBeVisible();
  await expect(page.getByRole('status', { name: th('workspace:status.owner') })).toHaveText(
    th('workspace:lease.chip.standby'),
  );
  await expect(page.getByRole('button', { name: th('workspace:lease.start') })).toHaveCount(0);
  await startPage(page)
    .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
    .click();
  await expect(startPage(page)).toBeHidden();
  await expect.poll(() => server.availability.at(-1)).toEqual({ state: 'AVAILABLE' });
});

test('#1158 U2 v3: with the menu kept open at 1440 and both panes at their widest, the current work keeps its width and the call bar stacks its details', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    window.localStorage.setItem('dcontact.workspace.menu', 'open');
    // both side panes dragged to their widest: they give way before the current work does
    window.localStorage.setItem('dcontact.workspace.listWidth', '360');
    window.localStorage.setItem('dcontact.workspace.inspectorWidth', '480');
  });
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1, agentStatusV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'BUSY',
          stateSince: new Date(Date.now() - 60_000).toISOString(),
          reasonCode: null,
          changedBy: 'SYSTEM',
          afterWork: { state: 'AVAILABLE' },
        },
        interaction: {
          id: '55555555-5555-4555-8555-555555555555',
          state: 'ACTIVE',
          direction: 'INBOUND',
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '3',
          caller: '0810000004',
          callback: false,
          queue: { id: 'queue-1', name: 'Customer care' },
          offerExpiresAt: null,
          answeredAt: new Date(Date.now() - 30_000).toISOString(),
          endedAt: null,
        },
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/not-ready-reasons', (route) =>
    route.fulfill({ json: { reasons: [] } }),
  );
  await page.goto('/?tenant=demo');
  const menu = page.getByRole('navigation', { name: thRegExp('common:navigation.rail.work') });
  await expect(menu.getByRole('button', { name: th('ui:shell.collapseMenu') })).toBeVisible();
  const caller = page.locator('.aw-v3-context > .aw-call-caller');
  await expect(caller).toHaveText('0810000004');
  const lines = await page.evaluate(() => {
    const lineCount = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector)!;
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
      return Math.round(element.getBoundingClientRect().height / lineHeight);
    };
    return {
      main: document.querySelector('.aw-v3-main')!.getBoundingClientRect().width,
      caller: lineCount('.aw-v3-context > .aw-call-caller'),
      meta: lineCount('.aw-v3-phonebar .aw-call-meta'),
    };
  });
  // the number on one line; the queue details on at most two lines of their own
  expect(lines.main).toBeGreaterThanOrEqual(360);
  expect(lines.caller).toBe(1);
  expect(lines.meta).toBeLessThanOrEqual(2);
});

/** #1184 U4.1: the server answers the page's own document with another build's entry */
async function serveNewBuild(page: Page) {
  await page.route(
    (url) => url.pathname === '/',
    (route) =>
      route.request().resourceType() === 'fetch'
        ? route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><script type="module" src="/src/main-NewBuild1.tsx"></script>',
          })
        : route.fallback(),
  );
}

test('#1184 U4.1 v3: a new build shows a reload strip when no work is in hand', async ({
  page,
}) => {
  await page.clock.install();
  await mockApis(page, { shellV2: false, shellV3: true });
  await serveNewBuild(page);
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
  const strip = page.getByRole('region', { name: th('workspace:shellV3.newVersion.title') });
  await expect(strip).toHaveCount(0);

  await page.clock.fastForward(61_000);
  await expect(strip).toBeVisible();
  await expect(
    strip.getByRole('button', { name: th('workspace:shellV3.newVersion.reload') }),
  ).toBeVisible();
});

test('#1184 U4.1 v3: the reload strip waits while a call is in hand', async ({ page }) => {
  await page.clock.install();
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'BUSY',
        },
        interaction: {
          id: '44444444-4444-4444-8444-444444444444',
          state: 'ACTIVE',
          direction: 'INBOUND',
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '7',
          caller: '1201',
          callback: false,
          queue: { id: 'queue-1', name: 'Customer care' },
          offerExpiresAt: null,
          answeredAt: new Date().toISOString(),
          endedAt: null,
        },
      },
    }),
  );
  await serveNewBuild(page);
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();

  await page.clock.fastForward(61_000);
  await expect(page.getByRole('region', { name: th('workspace:shellV3.workInHand') })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole('region', { name: th('workspace:shellV3.newVersion.title') }),
  ).toHaveCount(0);
});

test('#1184 U4.1 v3: a menu page that fails to load says so and offers a reload while no work is in hand', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  const blocked = (url: URL) => url.pathname.endsWith('/src/internal-chat/internal-chat.tsx');
  await page.route(blocked, (route) => route.abort());
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();

  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.chat') })
    .click();
  const failed = page.getByRole('alert').filter({ hasText: th('workspace:shellV3.page.failed') });
  await expect(failed).toBeVisible();
  await expect(
    failed.getByRole('button', { name: th('workspace:shellV3.page.reload') }),
  ).toBeVisible();
  await expect(failed).toContainText(th('workspace:shellV3.page.failedIdle'));
  // the live work underneath is still there
  await rail(page)
    .getByRole('link', { name: thRegExp('common:navigation.rail.work') })
    .click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
});

/** #1184 U4.2: the menu offers my history (a Console app); its API answers one finished call */
async function mockHistory(page: Page) {
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    body.apps.push({
      id: 'agent-history',
      groupId: 'live',
      labelKey: 'navigation.apps.agentHistory',
      hostApp: 'console',
      path: '/?view=agent-history',
    });
    body.workspaceRail[0] = {
      id: 'work',
      labelKey: 'navigation.rail.work',
      items: [{ appId: 'agent-workspace' }, { appId: 'agent-history' }],
    };
    return route.fulfill({ status: 200, json: body });
  });
  const calls: string[] = [];
  await page.route('**/api/v1/workspace/agent/history/summary?*', (route) => {
    calls.push(new URL(route.request().url()).search);
    return route.fulfill({
      json: {
        period: { key: 'today', from: null, to: null, timeZone: 'Asia/Bangkok' },
        completed: 1,
        talk: { averageSeconds: 95, measuredCount: 1 },
        byDisposition: [{ disposition: 'RESOLVED', count: 1 }],
      },
    });
  });
  await page.route('**/api/v1/workspace/agent/history?*', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            interactionId: '55555555-5555-4555-8555-555555555555',
            channel: 'VOICE',
            startedAt: '2026-12-13T02:00:00.000Z',
            endedAt: '2026-12-13T02:01:35.000Z',
            disposition: 'RESOLVED',
            recordedAt: '2026-12-13T02:02:00.000Z',
            recordedAtSource: 'SERVER_COMMIT',
            legacy: false,
          },
        ],
        nextCursor: null,
      },
    }),
  );
  return calls;
}

test('#1184 U4.2 v3: my history opens inside the Workspace, the live work stays mounted and the URL keeps no filters', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  const calls = await mockHistory(page);
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const liveWork = page.getByRole('heading', { name: 'Agent Workspace', exact: true });
  await expect(liveWork).toBeVisible();
  const handle = await liveWork.elementHandle();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  const menuItem = workMenu(page).getByRole('link', {
    name: thRegExp('common:navigation.apps.agentHistory'),
  });
  await expect(menuItem).not.toHaveAttribute('target', /.+/);
  await menuItem.click();
  await expect(page).toHaveURL(/\?authHarness=1&tenant=demo#\/work\/agent-history$/);
  await expect(page.getByRole('heading', { name: th('history:title'), level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: th('history:summary.title') })).toBeVisible();
  await expect(liveWork).toBeHidden();
  // inside the shell the page has no landmark of its own
  await expect(page.getByRole('main')).toHaveCount(1);

  await page.getByRole('button', { name: th('history:summary.period.7d') }).click();
  await expect.poll(() => calls.at(-1)).toContain('period=7d');
  await expect(page).toHaveURL(/#\/work\/agent-history$/);

  await workMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.agentWorkspace') })
    .click();
  await expect(page).toHaveURL(/#\/work$/);
  await expect(liveWork).toBeVisible();
  expect(await handle!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
});

test('#1187 U7 v3: every page change moves the focus to the heading, also on a page that stayed mounted', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockHistory(page);
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toBeVisible();
  // the first page of a load keeps the browser's own start
  await page.waitForTimeout(300);
  await expect(heading).not.toBeFocused();

  const history = workMenu(page).getByRole('link', {
    name: thRegExp('common:navigation.apps.agentHistory'),
  });
  const work = workMenu(page).getByRole('link', {
    name: thRegExp('common:navigation.apps.agentWorkspace'),
  });
  const historyTitle = page.getByRole('heading', { name: th('history:title'), level: 1 });
  for (const visit of ['first', 'again']) {
    await history.press('Enter');
    await expect(historyTitle, visit).toBeFocused();
    await work.press('Enter');
    await expect(page.getByRole('heading', { name: 'Agent Workspace' }), visit).toBeFocused();
  }
  await page.goBack();
  await expect(historyTitle).toBeFocused();
});

test('#1184 U4.2 v3: during a call my history shows the way back to the call', async ({ page }) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockHistory(page);
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'BUSY',
        },
        interaction: {
          id: '44444444-4444-4444-8444-444444444444',
          state: 'ACTIVE',
          direction: 'INBOUND',
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '7',
          caller: '1201',
          callback: false,
          queue: { id: 'queue-1', name: 'Customer care' },
          offerExpiresAt: null,
          answeredAt: new Date().toISOString(),
          endedAt: null,
        },
      },
    }),
  );
  await page.goto('/?authHarness=1&tenant=demo#/work/agent-history');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: th('history:title'), level: 1 })).toBeVisible();
  const strip = page.getByRole('region', { name: th('workspace:shellV3.workInHand') });
  await expect(strip).toBeVisible();
  // the strip sits outside the scrolling content: a long page never scrolls the way back off screen
  expect(await strip.evaluate((el) => el.closest('main') === null)).toBe(true);
  await page.locator('main').evaluate((main) => {
    main.append(Object.assign(document.createElement('div'), { style: 'height: 3000px' }));
    main.scrollTop = 2000;
  });
  await expect(strip).toBeInViewport();
  await strip.getByRole('button', { name: th('workspace:shellV3.backToWork') }).click();
  await expect(page).toHaveURL(/#\/work$/);
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
});

const CASE_ID = '7a33ac96-d87d-4ca4-ab75-f27e40e943be';
const LINKED_WORK = '7f3c0000-0000-4000-8000-00000000a91e';
const CASE_SUBJECT = 'X200 unit is damaged, replacement requested';

/** #1184 U4.3: the menu also offers the team's cases; one open case, linked to one of my calls */
async function mockCases(page: Page) {
  await mockHistory(page);
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    for (const [id, labelKey, path] of [
      ['agent-history', 'navigation.apps.agentHistory', '/?view=agent-history'],
      ['team-cases', 'navigation.apps.teamCases', '/?view=team-cases'],
    ])
      body.apps.push({ id, groupId: 'live', labelKey, hostApp: 'console', path });
    body.workspaceRail[0] = {
      id: 'work',
      labelKey: 'navigation.rail.work',
      items: [{ appId: 'agent-workspace' }, { appId: 'agent-history' }, { appId: 'team-cases' }],
    };
    return route.fulfill({ status: 200, json: body });
  });
  const summary = {
    id: CASE_ID,
    subject: CASE_SUBJECT,
    contactId: 'c1',
    contactDisplayName: 'Napa Chanphen',
    status: 'OPEN',
    assigneeUserId: 'agent-one',
    version: 1,
    linkedWorkCount: 1,
    createdAt: '2026-11-18T10:02:00.000Z',
    updatedAt: '2026-11-19T02:15:00.000Z',
  };
  const people = { 'agent-one': 'Somying Jaidee' };
  const results: string[] = [];
  await page.route('**/api/v1/workspace/agent/interactions/*/wrapup-result', (route) => {
    results.push(route.request().url());
    return route.fulfill({
      json: {
        interactionId: LINKED_WORK,
        disposition: 'RESOLVED',
        note: null,
        recordedAt: '2026-11-18T10:05:00.000Z',
        recordedAtSource: 'SERVER_COMMIT',
        legacy: false,
      },
    });
  });
  await page.route('**/api/v1/workspace/agent/cases**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/api/v1/workspace/agent/cases', '');
    if (path === '')
      return route.fulfill({
        json: { items: [summary], nextCursor: null, people, teamName: 'Retail Support' },
      });
    if (path === '/team-agents')
      return route.fulfill({
        json: { items: [{ userId: 'agent-one', displayName: 'Somying Jaidee' }] },
      });
    if (path === `/${CASE_ID}`)
      return route.fulfill({
        json: {
          case: {
            ...summary,
            teamId: 't1',
            assigneeInTeam: true,
            reopenCount: 0,
            createdByUserId: 'agent-one',
            sourceInteractionId: null,
            resolvedAt: null,
            closedAt: null,
            activities: [
              {
                id: 'a2',
                kind: 'LINKED',
                occurredAt: '2026-11-18T10:02:00.000Z',
                actorUserId: 'agent-one',
                interactionId: LINKED_WORK,
                interactionMine: true,
                interactionChannel: 'VOICE',
                interactionDirection: 'INBOUND',
                body: null,
                fromStatus: null,
                toStatus: null,
                assigneeUserId: null,
              },
            ],
          },
          people,
          teamName: 'Retail Support',
          customer: { displayName: 'Napa Chanphen', company: 'Siam Retail Co.' },
        },
      });
    return route.fulfill({ status: 404 });
  });
  return results;
}

test('#1184 U4.3 v3: team cases open in the Workspace, a case has its own route and its history link stays in the tab', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockApis(page, { shellV2: false, shellV3: true });
  const results = await mockCases(page);
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  await workMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.teamCases') })
    .click();
  await expect(page).toHaveURL(/#\/work\/team-cases$/);
  await expect(page.getByRole('heading', { name: th('cases:title'), level: 1 })).toBeVisible();
  // at 1280 with the menu open the row action stays on screen (no hidden horizontal scroll)
  await expect(
    page.getByRole('button', { name: th('cases:openItem', { subject: CASE_SUBJECT }) }),
  ).toBeInViewport({ ratio: 1 });

  await page.getByRole('link', { name: CASE_SUBJECT }).click();
  await expect(page).toHaveURL(new RegExp(`#/work/team-cases/${CASE_ID}$`));
  await expect(page.getByRole('heading', { name: CASE_SUBJECT, level: 1 })).toBeVisible();
  // an unsent note outlives a trip to another page: the hidden case page is not reset
  const note = page.getByRole('textbox', { name: th('cases:note.label') });
  await note.fill('Called back, waiting for the invoice');

  await page.getByRole('link', { name: th('cases:timeline.openHistory') }).click();
  await expect(page).toHaveURL(new RegExp(`#/work/agent-history/${LINKED_WORK}$`));
  await expect(page.getByRole('heading', { name: th('history:title'), level: 1 })).toBeVisible();
  await expect.poll(() => results.length).toBeGreaterThan(0);
  // closing the work and following the same link again opens it again
  await page.getByRole('button', { name: th('history:back'), exact: true }).click();
  const opened = results.length;

  await page.goBack();
  await expect(page.getByRole('heading', { name: CASE_SUBJECT, level: 1 })).toBeVisible();
  await expect(note).toHaveValue('Called back, waiting for the invoice');
  await page.getByRole('link', { name: th('cases:timeline.openHistory') }).click();
  await expect(page).toHaveURL(new RegExp(`#/work/agent-history/${LINKED_WORK}$`));
  await expect.poll(() => results.length).toBeGreaterThan(opened);
  await expect(page.getByRole('button', { name: th('history:back'), exact: true })).toBeVisible();

  await page.goBack();
  await expect(page.getByRole('heading', { name: CASE_SUBJECT, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: th('cases:title'), level: 1 })).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
});

test('#1184 U4.3 v3: a Supervisor still reads cases in the management tab', async ({ page }) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockCases(page);
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent Workspace', exact: true })).toBeVisible();
  await expect(
    workMenu(page).getByRole('link', { name: thRegExp('common:navigation.apps.teamCases') }),
  ).toHaveAttribute('target', /.+/);
  await expect(
    workMenu(page).getByRole('link', { name: thRegExp('common:navigation.apps.agentHistory') }),
  ).not.toHaveAttribute('target', /.+/);
});

test('#1184 U4.4 v3: my quality scores open inside the Workspace during a shift', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    body.apps.push({
      id: 'my-quality',
      groupId: 'live',
      labelKey: 'navigation.apps.myQuality',
      hostApp: 'console',
      path: '/?view=my-quality',
    });
    body.workspaceRail[0] = {
      id: 'work',
      labelKey: 'navigation.rail.work',
      items: [{ appId: 'agent-workspace' }, { appId: 'my-quality' }],
    };
    return route.fulfill({ status: 200, json: body });
  });
  await page.route('**/api/v1/qm/my-evaluations', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            evaluationId: '2c9a0000-0000-4000-8000-000000000001',
            interactionId: '2c9a0000-0000-4000-8000-000000000002',
            channel: 'VOICE',
            interactionAt: '2026-12-12T03:00:00.000Z',
            formName: 'Service standard',
            formVersion: 1,
            rawScore: 90,
            finalScore: 90,
            autoFailed: false,
            publishedAt: '2026-12-12T05:00:00.000Z',
          },
        ],
        nextCursor: null,
      },
    }),
  );
  // hold the page's code so the skeleton (role status, named by its label) is on screen until it arrives
  let releaseChunk: () => void = () => undefined;
  const chunkHeld = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  await page.route('**/shift-pages/my-quality-page*', async (route) => {
    await chunkHeld;
    await route.continue();
  });
  await page.goto('/?authHarness=1&tenant=demo');
  await page.getByRole('button', { name: 'Sign in fixture', exact: true }).click();
  const liveWork = page.getByRole('heading', { name: 'Agent Workspace', exact: true });
  await expect(liveWork).toBeVisible();

  await workMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.myQuality') })
    .click();
  await expect(page).toHaveURL(/#\/work\/my-quality$/);
  await expect(
    page.getByRole('status', { name: th('workspace:shellV3.page.loading') }),
  ).toBeVisible();
  releaseChunk();
  await expect(
    page.getByRole('heading', { name: th('quality:mine.title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('grid', { name: th('quality:mine.list') })).toContainText('90%');
  await expect(liveWork).toBeHidden();
  await expect(page.getByRole('main')).toHaveCount(1);
});

/** #1185 U5: the team menu also offers the Supervisor's pages */
async function mockTeamPages(page: Page, appIds: readonly (readonly [string, string, string])[]) {
  await page.route('**/api/v1/me/navigation', (route) => {
    const body = navigation({ shellV2: false, shellV3: true });
    for (const [id, labelKey, path] of appIds)
      body.apps.push({ id, groupId: 'live', labelKey, hostApp: 'console', path });
    body.workspaceRail[2] = {
      id: 'team',
      labelKey: 'navigation.rail.team',
      items: [{ appId: 'supervisor-workspace' }, ...appIds.map(([appId]) => ({ appId }))],
    };
    return route.fulfill({ status: 200, json: body });
  });
}

const teamMenu = (page: Page) =>
  page.getByRole('navigation', { name: thRegExp('common:navigation.rail.team') });

const RECORDING = '0b7f8f0e-6a4f-4a7e-9a3e-0f5d6f2a9c11';
const PLAYBACK = '6f1e2d3c-4b5a-4978-8a6b-7c8d9e0f1a2b';

/** a 2-second 8 kHz mono WAV of silence for every chunk */
function silentWav(frameCount: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + frameCount * 2, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(frameCount * 2, 40);
  return Buffer.concat([header, Buffer.alloc(frameCount * 2)]);
}

test('#1185 U5.1 v3: a Supervisor listens to the team recordings in the Workspace, the live team view stays mounted', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockTeamPages(page, [
    ['team-recordings', 'navigation.apps.teamRecordings', '/?view=team-recordings'],
  ]);
  const chunks: string[] = [];
  await page.route('**/api/v1/recordings/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1/recordings', '');
    if (path === '/history')
      return route.fulfill({
        json: {
          asOf: '2026-12-13T00:00:00.000Z',
          items: [
            {
              recordingId: RECORDING,
              interactionId: RECORDING,
              status: 'READY',
              startedAt: '2026-12-12T03:00:00.000Z',
              endedAt: '2026-12-12T03:10:00.000Z',
              // long enough to still be playing when the page is left
              durationSec: 600,
              channelLayout: 'STEREO',
              queueName: 'Support',
              agentName: 'Somying Jaidee',
              capabilities: { play: true },
            },
          ],
          nextCursor: null,
        },
      });
    if (path === `/${RECORDING}/playback-sessions`)
      return route.fulfill({
        status: 201,
        json: {
          sessionId: PLAYBACK,
          expiresAt: '2026-12-13T00:05:00.000Z',
          transport: 'API_CHUNKS',
          format: {
            sampleRate: 8000,
            channels: 1,
            bitsPerSample: 16,
            totalFrames: 4_800_000,
            maxChunkFrames: 16000,
          },
        },
      });
    if (path === `/${RECORDING}/playback-sessions/${PLAYBACK}/chunks`) {
      const body = route.request().postDataJSON() as { frameCount: number };
      chunks.push(route.request().url());
      return route.fulfill({ contentType: 'audio/wav', body: silentWav(body.frameCount) });
    }
    return route.fulfill({ status: 204 });
  });
  await page.goto('/?authHarness=1&tenant=demo&view=supervisor#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const liveTeam = page.getByRole('heading', { name: th('supervisor:heading.title'), level: 1 });
  await expect(liveTeam).toBeVisible();
  const handle = await liveTeam.elementHandle();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  await teamMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.teamRecordings') })
    .click();
  await expect(page).toHaveURL(/view=supervisor#\/team\/team-recordings$/);
  await expect(page.getByRole('heading', { name: th('recordings:title'), level: 1 })).toBeVisible();
  await expect(liveTeam).toBeHidden();
  await expectOnShellMargin(
    page,
    page.getByRole('heading', { name: th('recordings:title'), level: 1 }),
  );
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(
    teamMenu(page).getByRole('link', { name: thRegExp('common:navigation.apps.teamRecordings') }),
  ).toHaveAttribute('aria-current', 'page');

  await page
    .getByRole('grid', { name: th('recordings:list') })
    .getByRole('button', { name: new RegExp(`^${th('recordings:listen')}`) })
    .click();
  const player = page.getByRole('region', { name: /Somying Jaidee/ });
  await player.getByRole('button', { name: th('recordings:player.play'), exact: true }).click();
  await expect.poll(() => chunks.length).toBeGreaterThan(0);

  await expect(
    player.getByRole('button', { name: th('recordings:player.pause'), exact: true }),
  ).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/#\/team\/live$/);
  await expect(liveTeam).toBeVisible();
  // the hidden page stops talking: its player is back on "play"
  await expect(
    page.getByRole('region', { name: /Somying Jaidee/, includeHidden: true }).getByRole('button', {
      name: th('recordings:player.play'),
      exact: true,
      includeHidden: true,
    }),
  ).toHaveCount(1);
  expect(await handle!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
});

test('#1185 U5.2 v3: the team history opens under the team button and keeps its filters out of the URL', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockTeamPages(page, [
    ['team-recordings', 'navigation.apps.teamRecordings', '/?view=team-recordings'],
    ['team-history', 'navigation.apps.teamHistory', '/?view=team-history'],
  ]);
  const team = { id: '7a33ac96-d87d-4ca4-ab75-f27e40e94a01', name: 'Customer Care' };
  const agent = { id: '7a33ac96-d87d-4ca4-ab75-f27e40e94b01', displayName: 'Somchai' };
  const row = {
    interactionId: '7a33ac96-d87d-4ca4-ab75-f27e40e94c01',
    agent,
    team,
    startedAt: '2026-12-12T07:00:00.000Z',
    endedAt: '2026-12-12T07:01:10.000Z',
    talkSeconds: 70,
    disposition: 'CUSTOMER_ASSISTED',
    recordedAt: '2026-12-12T07:02:00.000Z',
    recordedAtSource: 'SERVER_COMMIT',
    legacy: false,
  };
  await page.route('**/api/v1/team-history/**', (route) => {
    const path = new URL(route.request().url()).pathname.split('/team-history/')[1];
    if (path === 'teams')
      return route.fulfill({ json: { allTeams: false, items: [{ ...team, isActive: true }] } });
    if (path === 'summary')
      return route.fulfill({
        json: {
          teamId: team.id,
          period: {
            key: '7d',
            from: '2026-12-06T17:00:00.000Z',
            to: '2026-12-13T17:00:00.000Z',
            timeZone: 'Asia/Bangkok',
          },
          completed: 1,
          talk: { averageSeconds: 70, measuredCount: 1 },
          byDisposition: [{ disposition: 'CUSTOMER_ASSISTED', count: 1 }],
          byAgent: [{ agent, completed: 1, talk: { averageSeconds: 70, measuredCount: 1 } }],
          channels: ['VOICE'],
        },
      });
    if (path === 'items')
      return route.fulfill({ json: { teamId: team.id, items: [row], nextCursor: null } });
    if (path === `items/${row.interactionId}`)
      return route.fulfill({ json: { ...row, note: 'Call back tomorrow morning' } });
    return route.fulfill({ status: 404, json: { code: 'RESOURCE_NOT_FOUND' } });
  });
  await page.goto('/?authHarness=1&tenant=demo&view=supervisor#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: th('supervisor:heading.title'), level: 1 }),
  ).toBeVisible();

  await teamMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.teamHistory') })
    .click();
  await expect(page).toHaveURL(/view=supervisor#\/team\/team-history$/);
  await expect(
    page.getByRole('heading', { name: th('teamHistory:title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByText('Somchai').first()).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(1);
  // the Console keeps period and team in its query; inside the Workspace the route stays the page's own
  await expect(page).not.toHaveURL(/[?&](period|team|agent|interaction)=/);

  // a link to one piece of work (`#/team/team-history/<interaction>`) opens it in place
  await page.evaluate((id) => {
    window.location.hash = `#/team/team-history/${id}`;
  }, row.interactionId);
  await expect(page.getByText('Call back tomorrow morning')).toBeVisible();

  // a team page never opens under my work, even with the Supervisor view in the query
  await page.evaluate(() => {
    window.location.hash = '#/work/team-history';
  });
  await expect(page.getByRole('heading', { name: th('teamHistory:title'), level: 1 })).toBeHidden();
});

test('#1185 U5.3 v3: the team call evaluations open under the team button', async ({ page }) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockTeamPages(page, [
    ['team-evaluations', 'navigation.apps.teamEvaluations', '/?view=team-evaluations'],
  ]);
  await page.route('**/api/v1/qm/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1/qm', '');
    if (path === '/team-interactions')
      return route.fulfill({
        json: {
          asOf: '2026-12-13T00:00:00.000Z',
          items: [
            {
              interactionId: '0b7f8f0e-6a4f-4a7e-9a3e-0f5d6f2a9c11',
              agentId: 'agent-1',
              agentName: 'Somying Jaidee',
              queueName: 'Support',
              channel: 'VOICE',
              acceptedAt: '2026-12-12T03:00:00.000Z',
              endedAt: '2026-12-12T03:05:00.000Z',
              hasRecording: true,
              evaluation: null,
            },
          ],
          nextCursor: null,
        },
      });
    if (path === '/forms') return route.fulfill({ json: { items: [] } });
    return route.fulfill({ status: 404, json: { code: 'RESOURCE_NOT_FOUND' } });
  });
  await page.goto('/?authHarness=1&tenant=demo&view=supervisor#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: th('supervisor:heading.title'), level: 1 }),
  ).toBeVisible();

  await teamMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.teamEvaluations') })
    .click();
  await expect(page).toHaveURL(/view=supervisor#\/team\/team-evaluations$/);
  await expect(
    page.getByRole('heading', { name: th('quality:team.title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('grid', { name: th('quality:team.list') })).toContainText(
    'Somying Jaidee',
  );
  await expect(page.getByRole('main')).toHaveCount(1);
});

/** #1185 U5: a shared page sits on the shell's own margin, so its title starts where the content area does */
async function expectOnShellMargin(page: Page, heading: Locator) {
  const main = page.getByRole('main');
  const [mainBox, headingBox, paddingLeft] = await Promise.all([
    main.boundingBox(),
    heading.boundingBox(),
    main.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft)),
  ]);
  expect(Math.round(headingBox!.x)).toBe(Math.round(mainBox!.x + paddingLeft));
}

test('#1185 U5.4–5.5 v3: leave requests and adherence open under the team button', async ({
  page,
}) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockTeamPages(page, [
    ['wfm-time-off', 'navigation.apps.wfmTimeOff', '/?view=wfm-time-off'],
    ['wfm-adherence', 'navigation.apps.wfmAdherence', '/?view=wfm-adherence'],
  ]);
  const asked: string[] = [];
  await page.route('**/api/v1/wfm/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1/wfm', '');
    asked.push(path);
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/?authHarness=1&tenant=demo&view=supervisor#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  const liveTeam = page.getByRole('heading', { name: th('supervisor:heading.title'), level: 1 });
  await expect(liveTeam).toBeVisible();

  await teamMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.wfmTimeOff') })
    .click();
  await expect(page).toHaveURL(/view=supervisor#\/team\/wfm-time-off$/);
  await expect(
    page.getByRole('heading', { name: th('wfm:timeOff.title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByText(th('wfm:timeOff.emptyPending'))).toBeVisible();
  await expectOnShellMargin(
    page,
    page.getByRole('heading', { name: th('wfm:timeOff.title'), level: 1 }),
  );
  await expect(liveTeam).toBeHidden();

  await teamMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.wfmAdherence') })
    .click();
  await expect(page).toHaveURL(/view=supervisor#\/team\/wfm-adherence$/);
  await expect(
    page.getByRole('heading', { name: th('wfm:adherence.title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(1);
  expect(asked.some((path) => path.startsWith('/time-off-requests'))).toBe(true);
  expect(asked.some((path) => path.startsWith('/adherence'))).toBe(true);
});

test('#1185 U5.6 v3: the preview campaigns open under the team button', async ({ page }) => {
  await mockApis(page, { shellV2: false, shellV3: true });
  await mockTeamPages(page, [
    ['outbound-preview', 'navigation.apps.outboundPreview', '/?view=outbound-preview'],
  ]);
  await page.route('**/api/v1/outbound/preview-campaigns**', (route) => {
    const path = new URL(route.request().url()).pathname.replace(
      '/api/v1/outbound/preview-campaigns',
      '',
    );
    if (path === '/options')
      return route.fulfill({
        json: {
          role: 'SUPERVISOR',
          teams: [{ id: 'team-1', name: 'Care', queues: [{ id: 'queue-1', name: 'Care voice' }] }],
          purposes: ['SERVICE', 'COLLECTION', 'MARKETING'],
          limits: { addMax: 500, nameMax: 80 },
        },
      });
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/?authHarness=1&tenant=demo&view=supervisor#/team/live');
  await page.getByRole('button', { name: 'Supervisor fixture', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: th('supervisor:heading.title'), level: 1 }),
  ).toBeVisible();

  await teamMenu(page)
    .getByRole('link', { name: thRegExp('common:navigation.apps.outboundPreview') })
    .click();
  await expect(page).toHaveURL(/view=supervisor#\/team\/outbound-preview$/);
  await expect(page.getByRole('heading', { name: th('outbound:title'), level: 1 })).toBeVisible();
  await expect(page.getByText(th('outbound:empty'))).toBeVisible();
  await expectOnShellMargin(
    page,
    page.getByRole('heading', { name: th('outbound:title'), level: 1 }),
  );
  await expect(page.getByRole('main')).toHaveCount(1);
});

/** #1187 U7.3: the sign-in is inside its last 15 minutes while a call is in hand */
async function openWithCallBeforeSessionEnds(page: Page, query = '') {
  await mockApis(page, { shellV2: false, shellV3: true });
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      json: {
        capabilities: { voiceWrapupV1: 1 },
        agent: {
          id: 'agent-1000',
          displayName: 'Somchai Jaidee',
          extension: '1000',
          state: 'BUSY',
        },
        interaction: {
          id: '44444444-4444-4444-8444-444444444444',
          state: 'ACTIVE',
          direction: 'INBOUND',
          voiceWrapupPolicy: 'VOICE_NOTE_V1',
          version: '7',
          caller: '0810000004',
          callback: false,
          queue: { id: 'queue-1', name: 'Customer care' },
          offerExpiresAt: null,
          answeredAt: new Date().toISOString(),
          endedAt: null,
        },
      },
    }),
  );
  await page.goto(`/?authHarness=1&tenant=demo${query}`);
  await page.getByRole('button', { name: 'Session ending fixture', exact: true }).click();
  await expect(page.locator('.aw-v3-context > .aw-call-caller')).toHaveText('0810000004');
}

const sessionStrip = (page: Page) =>
  page
    .getByRole('region')
    .filter({ has: page.getByRole('status') })
    .filter({ hasText: th('workspace:shellV3.sessionEnding.title', { time: '' }).split('  ')[0]! });

/** an identity provider whose new session lasts `lifetime` seconds */
async function mockSignIn(page: Page, lifetime: number) {
  const issuer = 'http://127.0.0.1:4173/oidc';
  const seen: { prompt: string | null }[] = [];
  let nonce = '';
  const context = page.context();
  await context.route('**/oidc/.well-known/openid-configuration', (route) =>
    route.fulfill({
      json: {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
      },
    }),
  );
  await context.route('**/oidc/authorize**', (route) => {
    const request = new URL(route.request().url());
    seen.push({ prompt: request.searchParams.get('prompt') });
    nonce = request.searchParams.get('nonce') ?? '';
    const callback = new URL(request.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', 'synthetic-code');
    callback.searchParams.set('state', request.searchParams.get('state')!);
    return route.fulfill({ status: 302, headers: { location: callback.href } });
  });
  const unsigned = (claims: object) =>
    `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.synthetic`;
  await context.route('**/oidc/token', (route) => {
    const now = Math.floor(Date.now() / 1000);
    // a refresh never moves the end of the session, only signing in again does
    const refreshed = route.request().postData()?.includes('grant_type=refresh_token');
    return route.fulfill({
      json: {
        access_token: unsigned({ realm_access: { roles: ['agent', 'supervisor'] } }),
        refresh_token: unsigned({ iat: now, exp: now + (refreshed ? 600 : lifetime) }),
        token_type: 'Bearer',
        expires_in: 300,
        id_token: unsigned({
          iss: issuer,
          sub: 'agent-one',
          aud: 'agent-desktop',
          exp: now + 300,
          iat: now,
          nonce,
          tenant_id: '00000000-0000-4000-8000-000000000001',
          tenant_slug: 'demo',
          dc_user_id: 'agent-one',
        }),
      },
    });
  });
  await context.route('**/oidc/userinfo', (route) => route.fulfill({ json: { sub: 'agent-one' } }));
  return seen;
}

test('#1187 U7.3 v3: without renewal the strip tells the time and stays away once acknowledged', async ({
  page,
}) => {
  await openWithCallBeforeSessionEnds(page);
  const strip = sessionStrip(page);
  await expect(strip).toContainText(th('workspace:shellV3.sessionEnding.waitDetail'));
  await strip
    .getByRole('button', { name: th('workspace:shellV3.sessionEnding.acknowledge') })
    .click();
  await expect(strip).toHaveCount(0);
  // the focus was on the button: it moves to the content, not to <body>
  await expect(page.locator('#dc-main')).toBeFocused();
  // the next token refresh measures the same end again
  await page.getByRole('button', { name: 'Session ending fixture', exact: true }).click();
  await expect(page.locator('.aw-v3-context > .aw-call-caller')).toHaveText('0810000004');
  await expect(strip).toHaveCount(0);
});

test('#1187 U7.3 v3: renewing in a popup during a call keeps the page and the call', async ({
  page,
}) => {
  const seen = await mockSignIn(page, 36_000);
  await openWithCallBeforeSessionEnds(page, '&sessionRenewal=on');
  const origin = await page.evaluate(() => performance.timeOrigin);
  const popup = page.waitForEvent('popup');
  await sessionStrip(page)
    .getByRole('button', { name: th('workspace:shellV3.sessionEnding.renew'), exact: true })
    .click();
  const opened = await popup;
  await expect.poll(() => opened.isClosed()).toBe(true);
  await expect(sessionStrip(page)).toHaveCount(0);
  await expect(
    page
      .getByText(th('workspace:shellV3.sessionEnding.renewed', { time: '' }).split('  ')[0]!)
      .first(),
  ).toBeVisible();
  // the cookie alone must not count as a renewal
  expect(seen).toEqual([{ prompt: 'login' }]);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
  await expect(page.locator('.aw-v3-context > .aw-call-caller')).toHaveText('0810000004');
});

test('#1187 U7.3 v3: an identity provider that keeps the old end is reported, not called renewed', async ({
  page,
}) => {
  await mockSignIn(page, 600);
  await openWithCallBeforeSessionEnds(page, '&sessionRenewal=on');
  await sessionStrip(page)
    .getByRole('button', { name: th('workspace:shellV3.sessionEnding.renew'), exact: true })
    .click();
  await expect(
    page.getByText(th('workspace:shellV3.sessionEnding.unchanged')).first(),
  ).toBeVisible();
  await expect(sessionStrip(page)).toBeVisible();
});

test('#1187 U7.3 v3: a blocked popup leaves the sign-in, the call and the strip as they were', async ({
  page,
}) => {
  await mockSignIn(page, 36_000);
  await openWithCallBeforeSessionEnds(page, '&sessionRenewal=on');
  await page.evaluate(() => {
    window.open = () => null;
  });
  await sessionStrip(page)
    .getByRole('button', { name: th('workspace:shellV3.sessionEnding.renew'), exact: true })
    .click();
  await expect(page.getByText(th('workspace:shellV3.sessionEnding.failed')).first()).toBeVisible();
  await expect(sessionStrip(page)).toBeVisible();
  await expect(page.getByText(th('workspace:recovery.authRequired'))).toHaveCount(0);
  await expect(page.locator('.aw-v3-context > .aw-call-caller')).toHaveText('0810000004');
});

for (const [name, path] of [
  ['supervisor', '&view=supervisor'],
  ['chat', '#/chat'],
] as const)
  test(`#1187 U7.3 v3: when the sign-in ends on the ${name} page it offers to sign in again there`, async ({
    page,
  }) => {
    await mockApis(page, { shellV2: false, shellV3: true });
    await page.goto(`/?authHarness=1&tenant=demo${path}`);
    await page.getByRole('button', { name: 'Session ending fixture', exact: true }).click();
    await expect(sessionStrip(page)).toBeVisible();
    await page.getByRole('button', { name: 'Expire fixture', exact: true }).click();
    await expect(page.getByText(th('workspace:recovery.authRequired'))).toBeVisible();
    await expect(
      page.getByRole('button', { name: th('workspace:recovery.signIn'), exact: true }),
    ).toBeVisible();
    await expect(sessionStrip(page)).toHaveCount(0);
  });
