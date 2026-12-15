import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { th } from '../e2e/catalog';
import { outcome } from './wrapup-outcome';
import { escapeRegExp } from '../e2e/locale-match';

/**
 * #1201 a chat flow on the real stack (`FLOWS=on`, `WEBCHAT=on`):
 *
 * the Admin signs in to Console and opens Flows → a flow (greeting → quick-reply question → queue) is
 * created and published through the flows API with the Admin's own session → it is bound to the
 * tenant's first enabled Web Chat widget → a visitor writes from the widget's preview page and the flow
 * greets them, asks, and hands the chat to the queue → agent1000 accepts the offer and they talk → the
 * visitor ends the chat and the Agent saves the result → the widget is bound back to what it had.
 *
 * A trial tool, not acceptance: it leaves a published flow named "Trial flow <stamp>" in the tenant.
 *
 * Where work rings on D-Phone (device-hub), the Agent part needs one of agent1000's D-Phones online and
 * chosen: sign a local dev D-Phone in with `dphone-sign-in.mjs` and pass its deviceId as
 * WEBCHAT_TRIAL_DEVICE. Without it the hand-off takes the flow's failed exit and the Agent part is
 * skipped. The Agent ends the work at the end of the run.
 *
 * The second test needs no Agent: a flow that asks "open now?" answers one visitor in open hours, one
 * outside them and one on a closure. It keeps its own schedule ("Trial hours"), closure set ("Trial
 * closures") and flow ("Trial flow hours v1") in the tenant and uses them again on the next run.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/flow-trial');
const workspaceOrigin = process.env.WEBCHAT_TRIAL_WORKSPACE ?? 'http://localhost:5173';
const consoleOrigin = process.env.WEBCHAT_TRIAL_CONSOLE ?? 'http://localhost:5174';
/** dev realm passwords unless given; never printed */
const adminPassword = process.env.WEBCHAT_TRIAL_ADMIN_PASSWORD ?? 'admin1234';
const agentPassword = process.env.WEBCHAT_TRIAL_AGENT_PASSWORD ?? 'agent1234';

type Catalog = Record<string, unknown>;
const load = (path: string) => JSON.parse(readFileSync(resolve(here, path), 'utf8')) as Catalog;
const catalogs = {
  common: load('../../console/src/i18n/locales/th/common.json'),
  flows: load('../../console/src/i18n/locales/th/flows.json'),
  widget: load('../../../packages/webchat-widget/src/locales/th/widget.json'),
};
function text(catalog: keyof typeof catalogs, key: string, values: Record<string, string> = {}) {
  let node: unknown = catalogs[catalog];
  for (const part of key.split('.'))
    node = node && typeof node === 'object' ? (node as Catalog)[part] : undefined;
  if (typeof node !== 'string') throw new Error(`Missing catalog key: ${catalog}:${key}`);
  return node.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? '');
}

async function signIn(page: Page, url: string, username: string, password: string, button: string) {
  await page.goto(url);
  await page.getByRole('button', { name: button }).first().click();
  await page.waitForURL(/\/realms\/dcontact\//);
  await page.locator('#username').fill(username);
  if (!(await page.locator('#password').isVisible())) await page.locator('#kc-login').click();
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await page.waitForURL((current) => current.origin === new URL(url).origin);
  const thai = page.getByRole('button', { name: 'ไทย', exact: true }); // allow-thai: the language name the shell shows
  await thai.waitFor({ timeout: 30_000 });
  if ((await thai.getAttribute('aria-pressed')) !== 'true') await thai.click();
}

/** The Agent holds the work session and is Ready, whatever a previous run left behind. */
async function agentReady(page: Page): Promise<boolean> {
  const takeOver = page.getByRole('button', { name: th('workspace:lease.move') });
  const startHere = page.getByRole('button', { name: th('workspace:lease.start') });
  await page.addLocatorHandler(
    takeOver.or(startHere),
    async () => {
      if (await startHere.isVisible()) {
        await startHere.click({ timeout: 2_000 }).catch(() => undefined);
        return;
      }
      await takeOver.click({ timeout: 2_000 }).catch(() => undefined);
      await page
        .getByRole('button', { name: th('workspace:lease.confirm') })
        .click({ timeout: 5_000 })
        .catch(() => undefined);
    },
    { noWaitAfter: true },
  );
  const gate = page.getByRole('region', {
    name: new RegExp(`^${escapeRegExp(th('workspace:agentStatus.gate.title', { name: '' }))}`),
  });
  const workList = page.getByRole('region', { name: th('workspace:layout.work') });
  const enter = gate.getByRole('button', { name: th('workspace:agentStatus.gate.enter') });
  // a refused Ready says why in its body: keep it in the report
  page.on('response', async (response) => {
    if (response.url().endsWith('/agent/availability') && response.status() >= 400)
      console.log(`availability ${response.status()}: ${await response.text().catch(() => '')}`);
  });
  const deadline = Date.now() + 90_000;
  // the work list can show for a moment before the gate loads: the Agent is in only once the list
  // stays and the gate is gone on two checks in a row
  let settled = 0;
  while (settled < 2) {
    if (Date.now() > deadline) throw new Error('the Agent did not reach the Workspace in time');
    settled = (await workList.isVisible()) && !(await gate.isVisible()) ? settled + 1 : 0;
    if (await gate.isVisible()) {
      // the gate can close at any moment (the Agent got in): every step gives up quickly
      const quick = { timeout: 2_000 };
      await gate
        .getByRole('radio', { name: /^Ready/ })
        .check(quick)
        .catch(() => undefined);
      // the gate also asks which D-Phone rings; WEBCHAT_TRIAL_DEVICE names the trial's own device
      const device = process.env.WEBCHAT_TRIAL_DEVICE;
      const pick = gate.locator(`input[type=radio][value="${device}"]`);
      if (device && (await pick.count()) && !(await pick.isChecked(quick).catch(() => true)))
        await pick.check({ ...quick, force: true }).catch(() => undefined);
      // a deployment where calls ring on the D-Phone app needs one of the Agent's devices online;
      // Enter is also off while another tab holds the work, which the take-over handler clears
      const listed = await gate.locator('input[name="aw-gate-device"]').count();
      const online = await gate.locator('input[name="aw-gate-device"]:not([disabled])').count();
      if (listed > 0 && online === 0) return false;
      // a device that has just come online can be refused once while its line registers: try again
      await gate
        .getByRole('button', { name: th('workspace:agentStatus.gate.retry') })
        .click(quick)
        .catch(() => undefined);
      await enter.click({ timeout: 2_000 }).catch(() => undefined);
    }
    await page.waitForTimeout(1_000);
  }
  return true;
}

interface Entry {
  kind: string;
  id: string;
  name: string;
  enabled: boolean;
  flowId: string | null;
  revision: number;
}

type Call = (method: string, path: string, data?: unknown) => Promise<any>;

/** The Admin signed in to Console on the Flows page, and their API calls. */
async function adminSession(browser: Browser) {
  // ── the Admin opens Flows in Console; the page's own API calls carry the Admin's token ──
  const adminContext = await browser.newContext({
    locale: 'th-TH',
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
  });
  const admin = await adminContext.newPage();
  let token = '';
  admin.on('request', (request) => {
    const header = request.headers().authorization;
    if (request.url().includes('/api/v1/flows') && header?.startsWith('Bearer ')) token = header;
  });
  const flowsUrl = `${consoleOrigin}/?tenant=demo&view=flows`;
  await signIn(admin, flowsUrl, 'admin@demo.local', adminPassword, text('common', 'auth.signIn'));
  await admin.goto(flowsUrl);
  await expect(admin.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => token, { timeout: 30_000 }).not.toBe('');

  // through the Admin's page: the deployment's host may only resolve inside the browser
  const call = async (method: string, path: string, data?: unknown) => {
    const result = await admin.evaluate(
      async ({ url, method, token, body }) => {
        const response = await fetch(url, {
          method,
          headers: { authorization: token, 'content-type': 'application/json' },
          body,
        });
        return { ok: response.ok, status: response.status, text: await response.text() };
      },
      {
        url: `${consoleOrigin}${path}`,
        method,
        token,
        body: data === undefined ? undefined : JSON.stringify(data),
      },
    );
    expect(result.ok, `${method} ${path} → ${result.status} ${result.text}`).toBeTruthy();
    return result.text ? JSON.parse(result.text) : null;
  };
  const tenantId = JSON.parse(
    Buffer.from(token.slice('Bearer '.length).split('.')[1]!, 'base64url').toString('utf8'),
  ).tenant_id as string;
  return { admin, call: call as Call, tenantId };
}

/** A run that stopped half way left its trial flow on a widget: those widgets go back to no flow. */
async function releaseTrialFlows(call: Call, entries: Entry[]) {
  const listed = (await call('GET', '/api/v1/flows')) as { flows: { id: string; name: string }[] };
  const trialFlows = new Set(
    listed.flows.filter((f) => f.name.startsWith('Trial flow ')).map((f) => f.id),
  );
  for (const entry of entries.filter((e) => e.flowId && trialFlows.has(e.flowId))) {
    await call('PUT', `/api/v1/flows/entries/${entry.kind}/${entry.id}`, {
      expectedRevision: entry.revision,
      flowId: null,
    });
    entry.flowId = null;
    entry.revision += 1;
  }
}

/** A new visitor with the widget open on its preview page. */
async function openWidget(browser: Browser, tenantId: string, widgetId: string) {
  const visitorContext = await browser.newContext({
    locale: 'th-TH',
    viewport: { width: 900, height: 760 },
    ignoreHTTPSErrors: true,
  });
  const visitor = await visitorContext.newPage();
  await visitor.goto(`${consoleOrigin}/api/v1/webchat/demo?tenant=${tenantId}&widget=${widgetId}`);
  // the launcher's name carries the tenant's name once the widget knows it; its text does not
  await visitor
    .locator('button')
    .filter({ hasText: text('widget', 'launcher') })
    .click();
  const frame = visitor.frameLocator('iframe');
  return { visitor, frame };
}

test('chat flow: published flow greets, asks and hands the web chat to an Agent', async ({
  browser,
  page: agent,
}) => {
  test.setTimeout(360_000);
  mkdirSync(shots, { recursive: true });
  const shot = (page: Page, name: string) =>
    page.screenshot({ path: resolve(shots, `${name}.png`) });
  const stamp = Date.now().toString(36);
  const hello = `Flow hello ${stamp}`;
  const question = `Which team do you need ${stamp}?`;

  const { admin, call, tenantId } = await adminSession(browser);
  await shot(admin, '01-console-flows');
  const options = (await call('GET', '/api/v1/flows/options')) as {
    queues: { id: string; name: string }[];
    entries: Entry[];
  };
  const queue = options.queues.find((q) => /general/i.test(q.name)) ?? options.queues[0];
  const widget = options.entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.enabled);
  expect(queue, 'an active queue').toBeTruthy();
  expect(widget, 'an enabled Web Chat widget').toBeTruthy();

  await releaseTrialFlows(call, options.entries);

  // ── the Agent signs in and is Ready (before the widget changes, so a slow gate cannot leave it bound) ──
  await signIn(
    agent,
    `${workspaceOrigin}/?tenant=demo`,
    'agent1000@demo.local',
    agentPassword,
    th('dphone:embedAuth.signIn'),
  );
  const staffed = await agentReady(agent);
  await shot(agent, '00-workspace-gate');

  // ── a flow is created and published ──
  const label = (value: string) => ({ en: value, th: value });
  const document = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'team', type: 'string', label: 'Team', showToAgent: true, reportable: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'hello', type: 'PLAY', config: { text: label(hello) } },
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'QUICK_REPLY',
          prompt: label(question),
          options: [
            { portId: 'support', label: label('Support') },
            { portId: 'billing', label: label('Billing') },
          ],
          assign: 'team',
          timeoutSec: 120,
          maxAttempts: 2,
        },
      },
      { nodeId: 'toQueue', type: 'QUEUE', config: { queue: { value: queue!.id } } },
      { nodeId: 'sorry', type: 'END', config: { text: label(`No one is free ${stamp}`) } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'hello' } },
      { edgeId: 'e2', source: { nodeId: 'hello', portId: 'next' }, target: { nodeId: 'ask' } },
      { edgeId: 'e3', source: { nodeId: 'ask', portId: 'support' }, target: { nodeId: 'toQueue' } },
      { edgeId: 'e4', source: { nodeId: 'ask', portId: 'billing' }, target: { nodeId: 'toQueue' } },
      { edgeId: 'e5', source: { nodeId: 'ask', portId: 'noMatch' }, target: { nodeId: 'toQueue' } },
      { edgeId: 'e6', source: { nodeId: 'ask', portId: 'timeout' }, target: { nodeId: 'sorry' } },
      {
        edgeId: 'e7',
        source: { nodeId: 'toQueue', portId: 'failed' },
        target: { nodeId: 'sorry' },
      },
    ],
    settings: { fallbackNodeId: 'sorry' },
    layout: {
      nodes: {
        start: { x: 0, y: 0 },
        hello: { x: 0, y: 140 },
        ask: { x: 0, y: 280 },
        toQueue: { x: -160, y: 440 },
        sorry: { x: 160, y: 440 },
      },
    },
  };
  const flow = (await call('POST', '/api/v1/flows', {
    name: `Trial flow ${stamp}`,
    description: 'Solo trial (flow-trial.spec.ts)',
    family: 'CHAT',
    document,
  })) as { id: string };
  await call('POST', `/api/v1/flows/${flow.id}/publish`, { note: 'trial' });
  const before = widget!.flowId;
  let bound = (await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
    expectedRevision: widget!.revision,
    flowId: flow.id,
  })) as Entry;

  try {
    // the Admin sees the published flow in the designer
    await admin.goto(`${consoleOrigin}/?tenant=demo&view=flows&flow=${flow.id}`);
    await admin.waitForTimeout(3_000);
    await shot(admin, '02-console-designer');

    // ── a visitor writes; the flow greets, asks and hands over ──
    const { visitor, frame } = await openWidget(browser, tenantId, widget!.id);
    const composer = frame.getByRole('textbox', { name: text('widget', 'composer.label') });
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    await composer.fill(`Hi there ${stamp}`);
    await composer.press('Enter');
    await expect(frame.getByText(hello)).toBeVisible({ timeout: 30_000 });
    await expect(frame.getByText(question)).toBeVisible();
    await shot(visitor, '03-widget-flow-question');
    await frame.getByRole('button', { name: 'Support', exact: true }).click();
    if (!staffed) {
      // nobody is Ready in the queue: the hand-off takes the flow's failed exit
      await expect(frame.getByText(`No one is free ${stamp}`)).toBeVisible({ timeout: 30_000 });
      await shot(visitor, '04-widget-no-agent');
      test.info().annotations.push({
        type: 'skipped',
        description:
          'the Agent part: no D-Phone of agent1000 is online (or WEBCHAT_TRIAL_DEVICE is not set), so it cannot be Ready',
      });
      return;
    }
    await expect(frame.getByText(text('widget', 'waiting'))).toBeVisible({ timeout: 30_000 });
    await shot(visitor, '04-widget-waiting');

    // ── the offer reaches the Agent; they talk ──
    const offers = agent.getByRole('region', { name: th('workspace:chat.offer.region') });
    // the offer names the visitor, not the message: accept it within its 20 seconds, then the chat
    // that opens must be this run's
    const accept = offers.getByRole('button', { name: th('workspace:chat.offer.accept') }).first();
    await expect(accept).toBeVisible({ timeout: 30_000 });
    await shot(agent, '05-workspace-offer');
    await accept.click();
    const log = agent.getByRole('log');
    await expect(log).toContainText(`Hi there ${stamp}`);
    const reply = agent.getByRole('textbox', { name: th('workspace:chat.composer.label') });
    await reply.fill(`Agent here ${stamp}`);
    await reply.press('Enter');
    await expect(frame.getByText(`Agent here ${stamp}`)).toBeVisible({ timeout: 20_000 });
    await shot(agent, '06-workspace-chat');

    // ── the visitor ends the chat and the Agent saves the result ──
    await frame.getByRole('button', { name: text('widget', 'end') }).click();
    await frame
      .getByRole('alertdialog')
      .getByRole('button', { name: text('widget', 'endConfirm') })
      .click();
    await expect(agent.getByText(th('workspace:chat.closed.hint'))).toBeVisible({
      timeout: 20_000,
    });
    await agent.getByRole('button', { name: th('workspace:chat.closed.goWrapup') }).click();
    const wrapup = agent.getByRole('article', { name: th('workspace:chat.wrapup.title') });
    await outcome(wrapup, 'assisted').click();
    await wrapup.getByLabel(th('workspace:wrapup.note')).fill(`Flow trial ${stamp}`);
    await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    await expect(agent.getByText(th('workspace:chat.capacity', { count: 0, max: 3 }))).toBeVisible({
      timeout: 20_000,
    });
    await shot(agent, '07-workspace-done');
  } finally {
    // the Agent ends the work it started, so calls do not ring on the trial's D-Phone afterwards
    if (staffed) {
      await agent
        .getByRole('button', { name: th('workspace:agentStatus.endWork') })
        .click({ timeout: 10_000 })
        .catch(() => undefined);
      await expect(
        agent.getByRole('region', {
          name: new RegExp(
            `^${escapeRegExp(th('workspace:agentStatus.gate.title', { name: '' }))}`,
          ),
        }),
      )
        .toBeVisible({ timeout: 15_000 })
        .catch(() => console.log('the Agent may still be Ready: end the work in the Workspace'));
    }
    // the widget goes back to what it had before the trial
    bound = (await call('GET', '/api/v1/flows/options')).entries.find(
      (e: Entry) => e.kind === 'WEBCHAT_WIDGET' && e.id === widget!.id,
    );
    await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
      expectedRevision: bound.revision,
      flowId: before,
    });
  }
});

test('chat flow: business hours and closures choose the branch', async ({ browser }) => {
  test.setTimeout(240_000);
  mkdirSync(shots, { recursive: true });
  const { admin, call, tenantId } = await adminSession(browser);
  const options = (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] };
  const widget = options.entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.enabled);
  expect(widget, 'an enabled Web Chat widget').toBeTruthy();
  await releaseTrialFlows(call, options.entries);

  // ── the trial's own closure set and schedule, created once ──
  const timezone = 'Asia/Bangkok';
  const dateAt = (days: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(Date.now() + days * 86_400_000);
  const everyDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '24:00' }));
  // three days away, so a run around midnight stays outside it
  const otherDay = [(new Date(`${dateAt(0)}T00:00:00Z`).getUTCDay() + 3) % 7].map((day) => ({
    day,
    open: '09:00',
    close: '17:00',
  }));
  interface Named {
    id: string;
    name: string;
    updatedAt: string;
    open?: boolean;
  }
  const hours = () =>
    call('GET', '/api/v1/business-hours') as Promise<{ schedules: Named[]; closureSets: Named[] }>;
  const save = async (path: string, existing: Named | undefined, body: Record<string, unknown>) =>
    (existing
      ? await call('PUT', `${path}/${existing.id}`, {
          ...body,
          expectedUpdatedAt: existing.updatedAt,
        })
      : await call('POST', path, body)) as { id: string };
  const closures = await save(
    '/api/v1/business-hours/closure-sets',
    (await hours()).closureSets.find((set) => set.name === 'Trial closures'),
    {
      name: 'Trial closures',
      closures: [
        {
          name: 'Trial closure',
          startDate: dateAt(-1),
          endDate: dateAt(1),
          startTime: null,
          endTime: null,
          recursYearly: false,
        },
      ],
    },
  );
  const setHours = async (weekly: typeof everyDay, closureSetId: string | null) => {
    const named = (list: Named[]) => list.find((item) => item.name === 'Trial hours');
    await save('/api/v1/business-hours', named((await hours()).schedules), {
      name: 'Trial hours',
      timezone,
      weekly,
      status: 'ACTIVE',
      closureSetId,
    });
    return named((await hours()).schedules)!;
  };
  const schedule = await setHours(everyDay, null);

  // ── the flow asks "open now?" and says which way it went ──
  // a step that fails goes to the fallback, whose own text keeps it apart from "closed"
  const says = {
    open: 'Trial: we are open',
    closed: 'Trial: we are closed',
    broken: 'Trial: the hours step failed',
  };
  const end = (nodeId: keyof typeof says) => ({
    nodeId,
    type: 'END',
    config: { text: { en: says[nodeId], th: says[nodeId] } },
  });
  const flowName = 'Trial flow hours v1';
  const listed = (await call('GET', '/api/v1/flows')) as { flows: { id: string; name: string }[] };
  let flowId = listed.flows.find((flow) => flow.name === flowName)?.id;
  if (!flowId) {
    const flow = (await call('POST', '/api/v1/flows', {
      name: flowName,
      description: 'Solo trial (flow-trial.spec.ts)',
      family: 'CHAT',
      document: {
        schemaVersion: 'FLOW_AUTHORING_V1',
        family: 'CHAT',
        variables: [],
        trigger: { nodeId: 'start', type: 'TRIGGER' },
        nodes: [
          {
            nodeId: 'hours',
            type: 'CONDITION',
            config: { kind: 'BUSINESS_HOURS', scheduleId: schedule.id },
          },
          end('open'),
          end('closed'),
          end('broken'),
        ],
        edges: [
          {
            edgeId: 'e1',
            source: { nodeId: 'start', portId: 'next' },
            target: { nodeId: 'hours' },
          },
          { edgeId: 'e2', source: { nodeId: 'hours', portId: 'open' }, target: { nodeId: 'open' } },
          {
            edgeId: 'e3',
            source: { nodeId: 'hours', portId: 'closed' },
            target: { nodeId: 'closed' },
          },
        ],
        settings: { fallbackNodeId: 'broken' },
        layout: {
          nodes: {
            start: { x: 0, y: 0 },
            hours: { x: 0, y: 140 },
            open: { x: -160, y: 300 },
            closed: { x: 160, y: 300 },
            broken: { x: 480, y: 300 },
          },
        },
      },
    })) as { id: string };
    await call('POST', `/api/v1/flows/${flow.id}/publish`, { note: 'trial' });
    flowId = flow.id;
  }
  const bind = async (id: string | null) => {
    const current = (
      (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] }
    ).entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.id === widget!.id)!;
    await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
      expectedRevision: current.revision,
      flowId: id,
    });
  };

  try {
    await bind(flowId);
    const cases = [
      { name: 'in-hours', weekly: everyDay, closureSetId: null, answer: 'open' },
      { name: 'out-of-hours', weekly: otherDay, closureSetId: null, answer: 'closed' },
      { name: 'closure', weekly: everyDay, closureSetId: closures.id, answer: 'closed' },
    ] as const;
    for (const [index, item] of cases.entries()) {
      await test.step(item.name, async () => {
        const saved = await setHours([...item.weekly], item.closureSetId);
        expect(saved.open, 'what the business hours page shows').toBe(item.answer === 'open');
        const { visitor, frame } = await openWidget(browser, tenantId, widget!.id);
        const composer = frame.getByRole('textbox', { name: text('widget', 'composer.label') });
        await expect(composer).toBeEnabled({ timeout: 30_000 });
        await composer.fill(`Are you open? (${item.name})`);
        await composer.press('Enter');
        await expect(frame.getByText(says[item.answer])).toBeVisible({ timeout: 30_000 });
        await expect(frame.getByText(says[item.answer === 'open' ? 'closed' : 'open'])).toHaveCount(
          0,
        );
        await visitor.screenshot({ path: resolve(shots, `1${index}-hours-${item.name}.png`) });
        await visitor.context().close();
      });
    }
    await admin.goto(`${consoleOrigin}/?tenant=demo&view=business-hours`);
    await expect(admin.getByText('Trial hours')).toBeVisible({ timeout: 30_000 });
    await admin.screenshot({ path: resolve(shots, '13-console-business-hours.png') });
  } finally {
    await bind(widget!.flowId);
    await setHours(everyDay, null);
  }
});
