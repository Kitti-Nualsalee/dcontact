import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { en, th } from './catalog';
import { bothLocales, thRegExp } from './locale-match';

/**
 * #938 status picker page after login and the status selector in Workspace (docs/agent-readiness-setup.md)
 * the mock server stores the Agent's status according to the availability/after-work commands sent (the API contract of #937)
 * `AGENT_STATUS_EVIDENCE_DIR=<dir>` = save evidence screenshots for the PR
 */
test.use({ locale: 'th-TH', viewport: { width: 1440, height: 900 } });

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
  pins: { appIds: ['agent-workspace'], source: 'SYSTEM', revision: 0 },
  limits: { maxPins: 15 },
  features: { shellV2: true },
};

const reasons = [
  { code: 'BREAK', labelTh: 'Short break', labelEn: 'Break' },
  { code: 'LUNCH', labelTh: 'Lunch break', labelEn: 'Lunch' },
  { code: 'MEETING', labelTh: 'Team meeting', labelEn: 'Meeting' },
  { code: 'BACK_OFFICE', labelTh: 'Back office work', labelEn: 'Back office' },
];

type Agent = {
  id: string;
  displayName: string;
  extension: string;
  state: string;
  stateSince: string | null;
  reasonCode: string | null;
  changedBy: string;
  systemReason?: string;
  changedByName?: string;
  changeNote?: string;
  afterWork: { state: string; reasonCode?: string };
};

async function open(
  page: Page,
  {
    interaction = null,
    agent = {},
    mic = 'ok',
    nav = navigation,
    reasonRequired = true,
  }: {
    interaction?: unknown;
    agent?: Partial<Agent>;
    mic?: 'ok' | 'denied';
    nav?: object;
    reasonRequired?: boolean;
  } = {},
) {
  const server = {
    agent: {
      id: 'agent-1000',
      displayName: 'Somchai Jaidee',
      extension: '1000',
      state: 'OFFLINE',
      stateSince: new Date(Date.now() - 65_000).toISOString(),
      reasonCode: null,
      changedBy: 'SYSTEM',
      afterWork: { state: 'AVAILABLE' },
      ...agent,
    } as Agent,
    commands: [] as unknown[],
    afterWork: [] as unknown[],
    sipRequests: 0,
  };
  if (mic === 'denied')
    await page.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: async () => {
          throw new DOMException('blocked', 'NotAllowedError');
        },
      });
    });
  await page.route('**/api/v1/me/navigation', (route) => route.fulfill({ status: 200, json: nav }));
  await page.route('**/api/v1/workspace/agent/snapshot', (route) =>
    route.fulfill({
      status: 200,
      json: {
        capabilities: { voiceWrapupV1: 1, agentStatusV1: 1 },
        agent: server.agent,
        interaction,
      },
    }),
  );
  await page.route('**/api/v1/workspace/agent/not-ready-reasons', (route) =>
    route.fulfill({ status: 200, json: { reasons, reasonRequired } }),
  );
  await page.route('**/api/v1/workspace/agent/availability', async (route) => {
    const body = route.request().postDataJSON() as { state: string; reasonCode?: string };
    server.commands.push(body);
    server.agent = {
      ...server.agent,
      state: body.state,
      reasonCode: body.reasonCode ?? null,
      stateSince: new Date().toISOString(),
      changedBy: 'AGENT',
    };
    await route.fulfill({ status: 200, json: body });
  });
  await page.route('**/api/v1/workspace/agent/after-work', async (route) => {
    const body = route.request().postDataJSON() as Agent['afterWork'];
    server.afterWork.push(body);
    server.agent = { ...server.agent, afterWork: body };
    await route.fulfill({ status: 200, json: { afterWork: body } });
  });
  await page.route('**/api/v1/workspace/agent/sip-credentials', (route) => {
    server.sipRequests += 1;
    return route.fulfill({
      status: 200,
      json: {
        leaseId: 'e2e-lease',
        extension: '1000',
        authorizationUsername: '1000',
        authorizationPassword: 'e2e-only',
        sipDomain: 'e2e.invalid',
        wssUrl: 'wss://e2e.invalid',
        telephonyNodeId: 'fs-e2e',
        iceServers: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });
  });
  await page.goto('/?tenant=demo');
  return server;
}

const gate = (page: Page) =>
  page.getByRole('region', {
    name: new RegExp(
      `^${bothLocales('workspace:agentStatus.gate.title', { name: 'Somchai Jaidee' })}$`,
    ),
  });
const enter = (page: Page) =>
  gate(page).getByRole('button', { name: th('workspace:agentStatus.gate.enter') });
const selector = (page: Page) =>
  page.getByRole('button', { name: thRegExp('workspace:agentStatus.selectorLabel') });

async function evidence(page: Page, name: string) {
  const dir = process.env.AGENT_STATUS_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

test('after login, choosing Not Ready requires choosing a reason first — enter Workspace without asking for the mic and without registering the phone', async ({
  page,
}) => {
  const server = await open(page);
  await expect(gate(page)).toBeVisible();
  await expect(gate(page).getByRole('radio', { name: /^Ready/ })).toBeChecked();
  await expect(
    page.getByRole('region', { name: new RegExp(`^${bothLocales('workspace:layout.work')}$`) }),
  ).toHaveCount(0);

  await gate(page)
    .getByRole('radio', { name: /^Not Ready/ })
    .check();
  await expect(enter(page)).toBeDisabled();
  await expect(gate(page)).toContainText(th('workspace:agentStatus.gate.pickReason'));
  await gate(page).getByRole('radio', { name: 'Lunch break' }).check();

  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id),
  ).toEqual([]);
  await evidence(page, 'agent-status-gate');

  await enter(page).click();
  await expect(gate(page)).toHaveCount(0);
  expect(server.commands).toEqual([{ state: 'BREAK', reasonCode: 'LUNCH' }]);
  await expect(selector(page)).toContainText(
    th('workspace:agentStatus.notReadyWith', { reason: 'Lunch break' }),
  );
  await expect(
    page.getByRole('region', { name: new RegExp(`^${bothLocales('workspace:layout.work')}$`) }),
  ).toBeVisible();
  await expect(page.getByRole('status', { name: th('workspace:status.dphone') })).toHaveText(
    th('dphone:phase.OFFLINE'),
  );
  await evidence(page, 'agent-status-selector');
});

test('#1329 where the tenant does not require a reason, Not Ready can start without one and is not shown as a cooldown', async ({
  page,
}) => {
  const server = await open(page, { reasonRequired: false });
  await gate(page)
    .getByRole('radio', { name: /^Not Ready/ })
    .check();
  await expect(
    gate(page).getByRole('radio', { name: th('workspace:agentStatus.noReason') }),
  ).toBeChecked();
  await expect(gate(page)).not.toContainText(th('workspace:agentStatus.gate.pickReason'));
  await expect(enter(page)).toBeEnabled();
  await evidence(page, 'agent-status-gate-no-reason');

  await enter(page).click();
  await expect(gate(page)).toHaveCount(0);
  expect(server.commands).toEqual([{ state: 'BREAK' }]);
  await expect(selector(page)).toContainText(th('workspace:agentStatus.state.BREAK'));
  await expect(page.getByText(th('workspace:agentStatus.cooldown'))).toHaveCount(0);

  // a reason can still be chosen, and back to none
  await selector(page).click();
  await page
    .getByRole('option', {
      name: th('workspace:agentStatus.notReadyWith', { reason: 'Lunch break' }),
      exact: true,
    })
    .click();
  await expect(selector(page)).toContainText(
    th('workspace:agentStatus.notReadyWith', { reason: 'Lunch break' }),
  );
  await selector(page).click();
  await page
    .getByRole('option', {
      name: th('workspace:agentStatus.notReadyWith', {
        reason: th('workspace:agentStatus.noReason'),
      }),
      exact: true,
    })
    .click();
  await expect.poll(() => server.commands.at(-1)).toEqual({ state: 'BREAK' });
});

test('Ready → fully prepared to take calls then enter Workspace, switch to Offline from the release-phone option', async ({
  page,
}) => {
  const server = await open(page);
  await enter(page).click();
  await expect(gate(page)).toHaveCount(0);
  expect(server.commands).toEqual([{ state: 'AVAILABLE' }]);
  await expect(selector(page)).toContainText('Ready');
  const phone = page.getByRole('status', { name: th('workspace:status.dphone') });
  await expect(phone).toHaveText(th('dphone:phase.READY'));

  // Not Ready keeps the phone — only Offline releases it (owner decision item 5)
  await selector(page).click();
  await page
    .getByRole('option', {
      name: th('workspace:agentStatus.notReadyWith', { reason: 'Team meeting' }),
      exact: true,
    })
    .click();
  await expect(selector(page)).toContainText(
    th('workspace:agentStatus.notReadyWith', { reason: 'Team meeting' }),
  );
  await expect(phone).toHaveText(th('dphone:phase.READY'));
  await selector(page).click();
  await page.getByRole('option', { name: 'Offline', exact: true }).click();
  await expect(selector(page)).toContainText('Offline');
  await expect(phone).not.toHaveText(th('dphone:phase.READY'));
  expect(server.commands).toEqual([
    { state: 'AVAILABLE' },
    { state: 'BREAK', reasonCode: 'MEETING' },
    { state: 'OFFLINE' },
  ]);

  // going back to Ready must prepare for calls again
  await selector(page).click();
  await page.getByRole('option', { name: 'Ready', exact: true }).click();
  await expect(selector(page)).toContainText('Ready');
  await expect(phone).toHaveText(th('dphone:phase.READY'));
});

test('mic denied → explains the fix, and enters as Not Ready · back-office work allowed', async ({
  page,
}) => {
  const server = await open(page, { mic: 'denied' });
  await enter(page).click();
  await expect(gate(page).getByRole('alert')).toContainText(
    th('workspace:agentStatus.failure.mic.title'),
  );
  await expect(
    gate(page).getByRole('button', { name: th('workspace:agentStatus.gate.retry') }),
  ).toBeVisible();
  expect(server.commands).toEqual([]);
  await evidence(page, 'agent-status-mic-denied');
  await gate(page)
    .getByRole('button', {
      name: th('workspace:agentStatus.gate.fallback', { reason: 'Back office work' }),
    })
    .click();
  await expect(gate(page)).toHaveCount(0);
  expect(server.commands).toEqual([{ state: 'BREAK', reasonCode: 'BACK_OFFICE' }]);
});

test('a call in hand when the page opens → skip the status picker page, and the status can be set after the work ends', async ({
  page,
}) => {
  const server = await open(page, {
    agent: { state: 'BUSY' },
    interaction: {
      id: '3f0c6c55-9a3e-4a51-9f53-0d7d1d3b8a21',
      state: 'ACTIVE',
      direction: 'INBOUND',
      version: '7',
      caller: '081-234-5678',
      queue: { id: 'queue-service', name: 'Customer Service' },
      offerExpiresAt: null,
      answeredAt: new Date(Date.now() - 30_000).toISOString(),
      endedAt: null,
    },
  });
  await expect(
    page.getByRole('region', { name: new RegExp(`^${bothLocales('workspace:layout.work')}$`) }),
  ).toBeVisible();
  await expect(gate(page)).toHaveCount(0);
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: th('workspace:agentState.BUSY') })
      .first(),
  ).toBeVisible();
  const afterWork = page.getByRole('button', { name: thRegExp('workspace:agentStatus.afterWork') });
  await expect(afterWork).toContainText('Ready');
  await afterWork.click();
  await page
    .getByRole('option', {
      name: th('workspace:agentStatus.notReadyWith', { reason: 'Lunch break' }),
      exact: true,
    })
    .click();
  await expect(afterWork).toContainText(
    th('workspace:agentStatus.notReadyWith', { reason: 'Lunch break' }),
  );
  expect(server.afterWork).toEqual([{ state: 'BREAK', reasonCode: 'LUNCH' }]);
  expect(server.commands).toEqual([]);
});

test('the status picker page remembers the last chosen status', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem('dcontact.workspace.lastStatus', JSON.stringify({ state: 'OFFLINE' })),
  );
  const server = await open(page);
  // owner decision item 6
  await expect(gate(page).getByRole('radio', { name: /^Offline/ })).toBeChecked();
  await enter(page).click();
  await expect(gate(page)).toHaveCount(0);
  expect(server.commands).toEqual([{ state: 'OFFLINE' }]);
  await expect(selector(page)).toContainText('Offline');
  await expect(page.getByRole('status', { name: th('workspace:status.dphone') })).toHaveText(
    th('dphone:phase.OFFLINE'),
  );
});

test('a Supervisor changes the status during use → a bar notifies and the user acknowledges', async ({
  page,
}) => {
  await page.clock.install();
  const server = await open(page);
  await gate(page)
    .getByRole('radio', { name: /^Not Ready/ })
    .check();
  await gate(page).getByRole('radio', { name: 'Short break' }).check();
  await enter(page).click();
  server.agent = {
    ...server.agent,
    state: 'BREAK',
    reasonCode: null,
    changedBy: 'SUPERVISOR',
    changedByName: 'Test Supervisor',
    changeNote: 'Urgent team meeting',
    stateSince: new Date().toISOString(),
  };
  // when idle, Workspace reads the snapshot every 15 seconds
  await page.clock.fastForward(16_000);
  const notice = page.locator('.aw-supervisor-notice');
  await expect(notice).toContainText('Test Supervisor');
  await expect(notice).toContainText('Urgent team meeting');
  await evidence(page, 'agent-status-supervisor');
  await notice
    .getByRole('button', { name: th('workspace:agentStatus.supervisor.acknowledge') })
    .click();
  await expect(notice).toHaveCount(0);
});

test('#1325 the system sets Not Ready after missed offers → it says why, and Ready takes the Agent back', async ({
  page,
}) => {
  await page.clock.install();
  const server = await open(page);
  await gate(page)
    .getByRole('radio', { name: /^Not Ready/ })
    .check();
  await gate(page).getByRole('radio', { name: 'Short break' }).check();
  await enter(page).click();
  await expect(gate(page)).toHaveCount(0);
  server.agent = {
    ...server.agent,
    state: 'BREAK',
    reasonCode: null,
    changedBy: 'SYSTEM',
    systemReason: 'MISSED_OFFERS',
    stateSince: new Date().toISOString(),
  };
  await page.clock.fastForward(16_000);
  const notice = page.locator('.aw-supervisor-notice');
  await expect(notice).toContainText(
    th('workspace:agentStatus.system.MISSED_OFFERS.notice').split('{{time}}')[1]!,
  );
  // the status stays a choice: unlike a cooldown, this state does not end by itself
  await expect(selector(page)).toContainText(
    th('workspace:agentStatus.system.MISSED_OFFERS.state'),
  );
  await evidence(page, 'agent-status-missed-offers');
  const before = server.commands.length;
  await notice.getByRole('button', { name: th('workspace:agentStatus.system.ready') }).click();
  await expect.poll(() => server.commands.slice(before)).toEqual([{ state: 'AVAILABLE' }]);
  // the button is gone; the keyboard goes on from the status
  await expect(notice).toHaveCount(0);
  await expect(selector(page)).toBeFocused();
});

test('#1325 v3: the reason of a Not Ready set by the system fits in the menu, in both languages', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => window.localStorage.setItem('dcontact.workspace.menu', 'open'));
  await page.clock.install();
  const server = await open(page, {
    nav: {
      ...navigation,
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
      workspaceRail: [
        { id: 'work', labelKey: 'navigation.rail.work', items: [{ appId: 'agent-workspace' }] },
      ],
      features: { shellV2: false, shellV3: true },
    },
  });
  await gate(page)
    .getByRole('radio', { name: /^Not Ready/ })
    .check();
  await gate(page).getByRole('radio', { name: 'Short break' }).check();
  await enter(page).click();
  await expect(gate(page)).toHaveCount(0);
  const value = page.locator('.aw-status-current button span').first();
  for (const reason of ['MISSED_OFFERS', 'WORK_CLOSED'] as const) {
    server.agent = {
      ...server.agent,
      state: 'BREAK',
      reasonCode: null,
      changedBy: 'SYSTEM',
      systemReason: reason,
      stateSince: new Date().toISOString(),
    };
    await page.clock.fastForward(16_000);
    for (const [language, text] of [
      ['ไทย', th], // allow-thai: the name of the language switch
      ['English', en],
    ] as const) {
      await page.getByRole('button', { name: language, exact: true }).click();
      await expect(value).toHaveText(text(`workspace:agentStatus.system.${reason}.state`));
      expect(
        await value.evaluate((node) => node.scrollWidth - node.clientWidth),
        `${reason} ${language}`,
      ).toBeLessThanOrEqual(0);
    }
    await evidence(page, `agent-status-v3-${reason}`);
  }
});

test('EN → the status picker page changes language without a reload', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'English' }).click();
  await expect(page.getByRole('region', { name: 'Hello, Somchai Jaidee' })).toBeVisible();
  await page.getByRole('radio', { name: /^Not Ready/ }).check();
  await expect(page.getByRole('radio', { name: 'Lunch' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enter Workspace' })).toBeDisabled();
});
