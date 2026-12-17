import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import type { Page, Route } from '@playwright/test';
import { th } from './catalog';

/**
 * #1112 Phone (ADR-040) step 2: the Phone area on the rail, dial pad, current call and own history.
 * The API is mocked; the real call is tried on Solo. `PHONE_EVIDENCE_DIR=<dir>` saves screenshots for the PR
 */
test.use({ locale: 'th-TH' });

type Call = {
  callId: string;
  direction?: 'outbound' | 'inbound';
  number: string | null;
  state: string;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
};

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
    {
      id: 'phone',
      groupId: 'live',
      labelKey: 'navigation.apps.phone',
      hostApp: 'workspace',
      path: '/#phone',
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
    {
      id: 'phone',
      labelKey: 'navigation.areas.phone',
      sections: [{ id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'phone' }] }],
    },
  ],
  pins: { appIds: ['agent-workspace', 'phone'], source: 'TENANT', revision: 0 },
  limits: { maxPins: 15 },
  features: { shellV2: true },
};

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

const earlier: Call[] = [
  {
    callId: 'c-1',
    number: '+66812345678',
    state: 'completed',
    startedAt: minutesAgo(30),
    answeredAt: minutesAgo(30),
    endedAt: minutesAgo(26),
    durationSeconds: 245,
  },
  {
    callId: 'c-2',
    number: '+6621234567',
    state: 'not_answered',
    startedAt: minutesAgo(90),
    answeredAt: null,
    endedAt: minutesAgo(89),
    durationSeconds: null,
  },
  {
    callId: 'c-3',
    number: '+66899999999',
    state: 'busy',
    startedAt: minutesAgo(200),
    answeredAt: null,
    endedAt: minutesAgo(200),
    durationSeconds: null,
  },
];

async function mockApis(
  page: Page,
  options: {
    history?: Call[];
    denied?: boolean;
    failHistory?: boolean;
    /** the D-Phone in the call; 'refuse' answers every command REFUSED */
    device?: 'ok' | 'refuse';
  } = {},
) {
  const commands: { callId: string | undefined; body: Record<string, unknown> }[] = [];
  let muted = false;
  const calls = (options.history ?? earlier).map((call) => ({
    direction: 'outbound' as const,
    ...call,
  }));
  /** #1112 step 3: a call to the user's Phone number, offered by `calls/current` once set */
  let incoming: Call | null = null;
  const dialled: { number: string; clientRequestId: string }[] = [];
  const hangups: string[] = [];
  let polls = 0;
  await page.route('**/api/v1/me/navigation', (route) =>
    route.fulfill({ status: 200, json: navigation }),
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
  await page.route('**/api/v1/phone/calls**', async (route: Route) => {
    if (options.denied) return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
    if (options.failHistory && route.request().method() === 'GET')
      return route.fulfill({ status: 500, json: { code: 'INTERNAL' } });
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.endsWith('/calls')) {
      const body = request.postDataJSON() as { number: string; clientRequestId: string };
      dialled.push(body);
      if (body.number === '0810000005')
        return route.fulfill({
          status: 200,
          json: { status: 'blocked', reason: 'DESTINATION_RESTRICTED' },
        });
      const call: Call = {
        callId: `c-new-${dialled.length}`,
        direction: 'outbound',
        number: '+66810000004',
        state: 'device_ringing',
        startedAt: new Date().toISOString(),
        answeredAt: null,
        endedAt: null,
        durationSeconds: null,
      };
      calls.unshift(call);
      polls = 0;
      return route.fulfill({ status: 201, json: { status: 'dialing', callId: call.callId } });
    }
    if (path.endsWith('/calls/current'))
      return route.fulfill({
        status: 200,
        json: {
          call: incoming && ['incoming', 'active'].includes(incoming.state) ? incoming : null,
        },
      });
    const id = path.split('/calls/')[1]?.split('/')[0];
    const call = calls.find((c) => c.callId === id);
    if (request.method() === 'POST' && call && path.endsWith('/hangup')) {
      hangups.push(call.callId);
      if (call.state === 'incoming') {
        Object.assign(call, { state: 'declined', endedAt: new Date().toISOString() });
        return route.fulfill({ status: 200, json: call });
      }
      Object.assign(call, {
        state: 'completed',
        endedAt: new Date().toISOString(),
        durationSeconds: call.answeredAt ? 12 : null,
      });
      return route.fulfill({ status: 200, json: call });
    }
    if (call?.direction === 'inbound') return route.fulfill({ status: 200, json: call });
    if (call) {
      polls += 1;
      if (call.state === 'device_ringing' && polls >= 2) Object.assign(call, { state: 'ringing' });
      else if (call.state === 'ringing' && polls >= 3)
        Object.assign(call, { state: 'active', answeredAt: new Date().toISOString() });
      return route.fulfill({ status: 200, json: call });
    }
    return route.fulfill({ status: 200, json: { calls, next: null } });
  });
  await page.route('**/api/v1/phone/devices', (route) =>
    route.fulfill({ status: 404, json: { message: 'Not Found' } }),
  );
  // registered last so it wins over the calls route: the D-Phone in the call, by Phone call id (no work session)
  await page.route('**/api/v1/phone/calls/*/microphone', async (route: Route) => {
    if (!options.device) return route.fulfill({ status: 200, json: { device: null } });
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      commands.push({ callId: new URL(request.url()).pathname.split('/')[5], body });
      if (options.device === 'refuse')
        return route.fulfill({
          status: 200,
          json: { commandId: body.commandId, outcome: 'REFUSED' },
        });
      muted = body.muted === true;
      return route.fulfill({
        status: 200,
        json: { commandId: body.commandId, outcome: 'APPLIED' },
      });
    }
    return route.fulfill({ status: 200, json: { device: { deviceId: 'device-1', muted } } });
  });
  return {
    dialled,
    hangups,
    commands,
    ring(call: Call) {
      incoming = { ...call, direction: 'inbound' };
      calls.unshift(incoming);
    },
  };
}

async function evidence(page: Page, name: string) {
  const dir = process.env.PHONE_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test('#1112: call a number, follow it to talk, hang up and call again from history', async ({
  page,
}) => {
  const api = await mockApis(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page
    .getByRole('link', { name: th('common:navigation.areas.phone') })
    .first()
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: th('workspace:phone.title') }),
  ).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(4);
  await evidence(page, 'phone-1440-th');

  const axe = await new AxeBuilder({ page }).include('.phone').analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);

  // a restricted number is refused with the reason, under the field
  const field = page.getByRole('textbox', { name: th('workspace:phone.dial.number') });
  await field.fill('0810000005');
  await page.getByRole('button', { name: th('workspace:phone.dial.call'), exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText(
    th('workspace:phone.problem.DESTINATION_RESTRICTED'),
  );

  // the keypad edits the number
  await field.fill('081000000');
  await page
    .getByRole('group', { name: th('workspace:phone.dial.keypad') })
    .getByRole('button', { name: '4', exact: true })
    .click();
  await expect(field).toHaveValue('0810000004');
  // the keypad keeps the keyboard on the key, so keys can be pressed in a row
  await expect(page.getByRole('button', { name: '4', exact: true })).toBeFocused();
  await field.press('Enter');

  const status = page.getByRole('status').filter({ hasText: /./ });
  await expect(status).toContainText(th('workspace:phone.state.device_ringing'));
  // the keyboard lands on Hang up; the timer is outside the live region
  await expect(page.getByRole('button', { name: th('workspace:phone.hangup') })).toBeFocused();
  await expect(status).toContainText(th('workspace:phone.state.active'), { timeout: 10_000 });
  await expect(status.locator('time')).toHaveCount(0);
  await evidence(page, 'phone-active-1440-th');
  expect(api.dialled.at(-1)?.number).toBe('0810000004');

  await page.keyboard.press('Enter');
  await expect(status).toContainText(th('workspace:phone.state.completed'));
  expect(api.hangups).toEqual(['c-new-2']);
  await expect(
    page.getByRole('button', { name: th('workspace:phone.callAgain'), exact: true }),
  ).toBeFocused();
  // the history row follows the end
  await expect(page.getByRole('row').nth(1)).toContainText(th('workspace:phone.state.completed'));

  // call again from the history row fills the pad
  await page.getByRole('button', { name: th('workspace:phone.close') }).click();
  await page
    .getByRole('button', {
      name: th('workspace:phone.history.callAgainLabel', { number: '0812345678' }),
    })
    .click();
  await expect(field).toHaveValue('0812345678');
  await expect(field).toBeFocused();

  // back to the live work keeps the Workspace underneath
  await page.setViewportSize({ width: 1280, height: 800 });
  await evidence(page, 'phone-1280-th');
});

test('#1112: empty history and no permission', async ({ page }) => {
  await mockApis(page, { history: [] });
  await page.goto('/#phone');
  await expect(page.getByText(th('workspace:phone.history.empty'))).toBeVisible();
  await evidence(page, 'phone-empty-th');

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await mockApis(page, { denied: true });
  await page.reload();
  await expect(
    page.getByRole('heading', { name: th('workspace:phone.denied.title') }),
  ).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(0);
});

test('#1112: history that fails to load says so, without an empty table', async ({ page }) => {
  await mockApis(page, { failHistory: true });
  await page.goto('/#phone');
  await expect(page.getByRole('alert')).toContainText(th('workspace:phone.history.failed'));
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(
    page.getByRole('textbox', { name: th('workspace:phone.dial.number') }),
  ).toBeVisible();
});

test('#1112 step 3: an incoming call shows while Phone is open, and declining keeps it in history', async ({
  page,
}) => {
  const api = await mockApis(page, {
    history: [
      {
        callId: 'c-missed',
        direction: 'inbound',
        number: null,
        state: 'missed',
        startedAt: minutesAgo(15),
        answeredAt: null,
        endedAt: minutesAgo(15),
        durationSeconds: null,
      },
      ...earlier,
    ],
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#phone');
  // a withheld caller has no number to call back
  const missed = page.getByRole('row').nth(1);
  await expect(missed).toContainText(th('workspace:phone.history.withheld'));
  await expect(missed).toContainText(th('workspace:phone.history.direction.inbound'));
  await expect(missed).toContainText(th('workspace:phone.state.missed'));
  await expect(missed.getByRole('button')).toHaveCount(0);

  api.ring({
    callId: 'c-in-1',
    number: '+66810000001',
    state: 'incoming',
    startedAt: new Date().toISOString(),
    answeredAt: null,
    endedAt: null,
    durationSeconds: null,
  });
  await expect(
    page.getByRole('heading', { level: 2, name: th('workspace:phone.current.incomingTitle') }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('0810000001', { exact: true }).first()).toBeVisible();
  const decline = page.getByRole('button', { name: th('workspace:phone.decline') });
  // the call is announced, and the keyboard is never put on Decline by itself
  await expect(page.locator('.phone > [role="status"]')).toHaveText(
    th('workspace:phone.announce.incoming', { number: '0810000001' }),
  );
  await expect(decline).not.toBeFocused();
  await decline.focus();
  await evidence(page, 'phone-incoming-1440-th');
  const axe = await new AxeBuilder({ page }).include('.phone').analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);

  await page.keyboard.press('Enter');
  const status = page.locator('.phone-current [role="status"]');
  await expect(status).toContainText(th('workspace:phone.state.declined'));
  expect(api.hangups).toEqual(['c-in-1']);
  await expect(
    page.getByRole('heading', { level: 2, name: th('workspace:phone.current.incomingTitle') }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: th('workspace:phone.callBack'), exact: true }),
  ).toBeVisible();
});

test('#1112 step 3: customer work blocks dialling with what to do', async ({ page }) => {
  await mockApis(page);
  await page.route('**/api/v1/phone/calls', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 200, json: { status: 'blocked', reason: 'PHONE_BUSY' } })
      : route.fallback(),
  );
  await page.goto('/#phone');
  await page.getByRole('textbox', { name: th('workspace:phone.dial.number') }).fill('0810000004');
  await page.getByRole('button', { name: th('workspace:phone.dial.call'), exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText(th('workspace:phone.problem.PHONE_BUSY'));
});

test('#1112 step 3: a call coming in while typing a number does not take Enter', async ({
  page,
}) => {
  const api = await mockApis(page);
  await page.goto('/#phone');
  const field = page.getByRole('textbox', { name: th('workspace:phone.dial.number') });
  await field.fill('08100');
  api.ring({
    callId: 'c-in-2',
    number: '+66810000001',
    state: 'incoming',
    startedAt: new Date().toISOString(),
    answeredAt: null,
    endedAt: null,
    durationSeconds: null,
  });
  await expect(
    page.getByRole('heading', { level: 2, name: th('workspace:phone.current.incomingTitle') }),
  ).toBeFocused({ timeout: 10_000 });
  await page.keyboard.type('00004');
  await page.keyboard.press('Enter');
  expect(api.hangups).toEqual([]);
  expect(api.dialled).toEqual([]);
});

test('#1112 step 3: mute and unmute the D-Phone from the call card', async ({ page }) => {
  const api = await mockApis(page, { device: 'ok' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#phone');
  await page.getByRole('textbox', { name: th('workspace:phone.dial.number') }).fill('0810000004');
  await page.getByRole('button', { name: th('workspace:phone.dial.call'), exact: true }).click();
  const status = page.locator('.phone-current [role="status"]');
  await expect(status).toContainText(th('workspace:phone.state.active'), { timeout: 10_000 });
  await expect(status).toContainText(th('workspace:phone.hint.activeMute'));

  // by keyboard: the focus must stay on the button through the command
  await page.getByRole('button', { name: th('workspace:phone.mute') }).focus();
  await page.keyboard.press('Enter');
  await expect(status).toContainText(th('workspace:phone.muted'));
  const unmute = page.getByRole('button', { name: th('workspace:phone.unmute') });
  await expect(unmute).toBeFocused();
  // Hang up stays first, so it never moves under the pointer
  await expect(page.locator('.phone-current .phone-actions button').first()).toHaveText(
    th('workspace:phone.hangup'),
  );
  expect(api.commands[0]).toMatchObject({ callId: 'c-new-1', body: { muted: true } });
  await evidence(page, 'phone-muted-1440-th');
  const axe = await new AxeBuilder({ page }).include('.phone').analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);

  await unmute.click();
  await expect(page.getByRole('button', { name: th('workspace:phone.mute') })).toBeVisible();
  await expect(status).not.toContainText(th('workspace:phone.muted'));
  expect(api.commands[1]).toMatchObject({ callId: 'c-new-1', body: { muted: false } });
});

test('#1112 step 3: a mute the D-Phone refuses says so; without a D-Phone there is no mute button', async ({
  page,
}) => {
  await mockApis(page, { device: 'refuse' });
  await page.goto('/#phone');
  await page.getByRole('textbox', { name: th('workspace:phone.dial.number') }).fill('0810000004');
  await page.getByRole('button', { name: th('workspace:phone.dial.call'), exact: true }).click();
  await page.getByRole('button', { name: th('workspace:phone.mute') }).click({ timeout: 10_000 });
  await expect(page.getByRole('alert')).toHaveText(th('workspace:phone.problem.MUTE_FAILED'));
  await expect(page.getByRole('button', { name: th('workspace:phone.mute') })).toBeVisible();

  const other = await page.context().newPage();
  await mockApis(other);
  await other.goto('/#phone');
  await other.getByRole('textbox', { name: th('workspace:phone.dial.number') }).fill('0810000004');
  await other.getByRole('button', { name: th('workspace:phone.dial.call'), exact: true }).click();
  await expect(other.locator('.phone-current [role="status"]')).toContainText(
    th('workspace:phone.hint.active'),
    { timeout: 10_000 },
  );
  await expect(other.getByRole('button', { name: th('workspace:phone.mute') })).toHaveCount(0);
});

test('#1112 step 3: away from Phone, an incoming call shows a notice that opens Phone', async ({
  page,
}) => {
  const api = await mockApis(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const notice = page.getByRole('region', { name: th('workspace:phone.notice.label') });
  await expect(notice).toHaveCount(0);
  api.ring({
    callId: 'c-in-2',
    number: '+66810000001',
    state: 'incoming',
    startedAt: new Date().toISOString(),
    answeredAt: null,
    endedAt: null,
    durationSeconds: null,
  });
  await expect(notice).toContainText(
    th('workspace:phone.notice.incoming', { number: '0810000001' }),
    { timeout: 10_000 },
  );
  await expect(notice).toContainText(th('workspace:phone.notice.hint'));
  await evidence(page, 'phone-notice-1440-th');
  const axe = await new AxeBuilder({ page }).include('.phone-incoming-notice').analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);

  await notice.getByRole('button', { name: th('workspace:phone.notice.open') }).click();
  await expect(page).toHaveURL(/#phone$/);
  // at once, not after the next poll, with the keyboard on the card
  const title = page.getByRole('heading', {
    level: 2,
    name: th('workspace:phone.current.incomingTitle'),
  });
  await expect(title).toBeVisible({ timeout: 1_500 });
  await expect(title).toBeFocused();
  await expect(notice).toHaveCount(0);
});

const phoneDevice = (index: number, online = false) => ({
  deviceId: `00000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
  kind: index % 2 ? 'mobile' : 'desktop',
  label: `D-Phone ${index}`,
  appVersion: '0.1.0',
  online,
  lastSeenAt: minutesAgo(index * 60),
});

test('My D-Phone: a Phone user with a full account revokes one device', async ({ page }) => {
  await mockApis(page);
  let devices = Array.from({ length: 10 }, (_, index) => phoneDevice(index, index === 0));
  const revoked: string[] = [];
  let busy = true;
  await page.route('**/api/v1/phone/devices**', (route) => {
    const id = /devices\/([^/]+)\/revoke$/.exec(new URL(route.request().url()).pathname)?.[1];
    if (!id) return route.fulfill({ status: 200, json: { devices, deviceLimit: 10 } });
    revoked.push(id);
    if (busy) {
      busy = false;
      return route.fulfill({ status: 409, json: { code: 'VOICE_DEVICE_BUSY' } });
    }
    devices = devices.filter((device) => device.deviceId !== id);
    return route.fulfill({ status: 200, json: { revoked: true } });
  });
  await page.goto('/?tenant=demo#phone');
  const open = page.getByRole('button', { name: th('dphone:deviceHub.title'), exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: th('dphone:deviceHub.title') });
  const full = dialog.getByText(th('dphone:deviceHub.full', { limit: 10 }));
  await expect(full).toBeVisible();
  await expect(dialog.getByRole('listitem')).toHaveCount(10);
  const violations = (await new AxeBuilder({ page }).include('[role="dialog"]').analyze())
    .violations;
  expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual([]);
  if (process.env.PHONE_EVIDENCE_DIR)
    await page.screenshot({ path: `${process.env.PHONE_EVIDENCE_DIR}/phone-devices.png` });

  // the first device is at the top of a list longer than the dialog
  await dialog
    .getByRole('button', { name: th('dphone:phoneDevices.revokeLabel', { label: 'D-Phone 0' }) })
    .click();
  const confirm = page.getByRole('alertdialog', {
    name: th('dphone:deviceHub.revokeTitle', { label: 'D-Phone 0' }),
  });
  await expect(confirm).toContainText(th('dphone:phoneDevices.revokeCall'));
  const submit = confirm.getByRole('button', {
    name: th('dphone:deviceHub.revokeConfirm'),
    exact: true,
  });
  await submit.focus();
  await page.keyboard.press('Enter');
  // refused while customer work is on it: the reason shows where the user is, and the keyboard stays there
  const refused = confirm.getByRole('alert');
  await expect(refused).toHaveText(th('dphone:phoneDevices.error.VOICE_DEVICE_BUSY'));
  await expect(refused).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeFocused();
  if (process.env.PHONE_EVIDENCE_DIR)
    await page.screenshot({ path: `${process.env.PHONE_EVIDENCE_DIR}/phone-devices-busy.png` });
  await page.keyboard.press('Enter');
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByRole('listitem')).toHaveCount(9);
  await expect(full).toBeHidden();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  expect(revoked).toEqual([phoneDevice(0).deviceId, phoneDevice(0).deviceId]);
  // the row is gone: the keyboard is still in the dialog, so Escape closes it
  await expect(dialog.getByText(th('dphone:phoneDevices.description'))).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
});

test('My D-Phone: a device already gone closes the confirmation and says so', async ({ page }) => {
  await mockApis(page);
  let devices = [phoneDevice(1), phoneDevice(2)];
  await page.route('**/api/v1/phone/devices**', (route) => {
    if (!route.request().url().endsWith('/revoke'))
      return route.fulfill({ status: 200, json: { devices, deviceLimit: 10 } });
    devices = [phoneDevice(2)];
    return route.fulfill({ status: 404, json: { code: 'DEVICE_UNKNOWN' } });
  });
  await page.goto('/?tenant=demo#phone');
  await page.getByRole('button', { name: th('dphone:deviceHub.title'), exact: true }).click();
  const dialog = page.getByRole('dialog', { name: th('dphone:deviceHub.title') });
  await dialog
    .getByRole('button', { name: th('dphone:phoneDevices.revokeLabel', { label: 'D-Phone 1' }) })
    .click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: th('dphone:deviceHub.revokeConfirm'), exact: true })
    .click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(dialog.getByRole('alert')).toHaveText(th('dphone:deviceHub.error.DEVICE_UNKNOWN'));
  await expect(dialog.getByRole('listitem')).toHaveCount(1);
});

test('My D-Phone: an incoming call is never covered by the dialogs', async ({ page }) => {
  const api = await mockApis(page);
  await page.route('**/api/v1/phone/devices', (route) =>
    route.fulfill({ status: 200, json: { devices: [phoneDevice(1)], deviceLimit: 10 } }),
  );
  await page.goto('/?tenant=demo#phone');
  const open = page.getByRole('button', { name: th('dphone:deviceHub.title'), exact: true });
  await open.click();
  await page
    .getByRole('button', { name: th('dphone:phoneDevices.revokeLabel', { label: 'D-Phone 1' }) })
    .click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  api.ring({
    callId: 'c-in-devices',
    number: '+66810000001',
    state: 'incoming',
    startedAt: new Date().toISOString(),
    answeredAt: null,
    endedAt: null,
    durationSeconds: null,
  });
  const title = page.getByRole('heading', {
    level: 2,
    name: th('workspace:phone.current.incomingTitle'),
  });
  await expect(title).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(title).toBeFocused();
  await expect(open).toBeDisabled();
  await expect(page.getByText(th('dphone:phoneDevices.afterCall'))).toBeVisible();
  if (process.env.PHONE_EVIDENCE_DIR)
    await page.screenshot({ path: `${process.env.PHONE_EVIDENCE_DIR}/phone-devices-call.png` });
});

test('My D-Phone: leaving the Phone page closes the dialog', async ({ page }) => {
  await mockApis(page);
  await page.route('**/api/v1/phone/devices', (route) =>
    route.fulfill({ status: 200, json: { devices: [], deviceLimit: 10 } }),
  );
  await page.goto('/?tenant=demo#phone');
  await page.getByRole('button', { name: th('dphone:deviceHub.title'), exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('My D-Phone: not offered without a Device Hub; a failed load can be retried', async ({
  page,
}) => {
  await mockApis(page);
  await page.goto('/?tenant=demo#phone');
  await expect(page.getByRole('heading', { name: th('workspace:phone.title') })).toBeVisible();
  const open = page.getByRole('button', { name: th('dphone:deviceHub.title'), exact: true });
  await expect(open).toHaveCount(0);

  let fail = true;
  await page.route('**/api/v1/phone/devices', (route) =>
    fail
      ? route.fulfill({ status: 500, json: { code: 'INTERNAL' } })
      : route.fulfill({ status: 200, json: { devices: [], deviceLimit: 10 } }),
  );
  await page.reload();
  await open.click();
  const dialog = page.getByRole('dialog', { name: th('dphone:deviceHub.title') });
  await expect(dialog.getByRole('alert')).toContainText(th('dphone:deviceHub.loadFailed'));
  fail = false;
  await dialog.getByRole('button', { name: th('dphone:deviceHub.retry'), exact: true }).click();
  await expect(dialog.getByText(th('dphone:phoneDevices.empty'))).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});
