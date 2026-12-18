import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { th } from '../e2e/catalog';
import { outcome } from './wrapup-outcome';
import {
  adminSession,
  agentPassword,
  agentReady,
  consoleOrigin,
  signIn,
  text,
  workspaceOrigin,
  type Call,
  type Entry,
} from './flow-trial-helpers';

/**
 * #1331 4e bots in a chat flow on the real stack (`FLOWS=on`, `WEBCHAT=on`, profile `sample-bot`):
 *
 * the sample outside bot (scripts/sample-participant-bot.mjs) answers at once, late through replyUrl
 * (202), or not at all; the API step looks the order up on the same endpoint; the practice bot
 * (SIMULATOR) answers from its script; a hand-off reaches the queue with the bot's summary.
 *
 * Needs an endpoint named BOT_TRIAL_ENDPOINT (default "Sample services") at http://sample-bot:8895
 * whose secret is the sample bot's SAMPLE_BOT_SECRET (docs/solo-uat.md, section Flow bots). The
 * Agent part needs agent1000 Ready (WEBCHAT_TRIAL_DEVICE as in flow-trial.spec.ts) or it is skipped.
 *
 * A trial tool, not acceptance: it leaves bots named "Trial sample bot" and "Trial practice bot" and
 * flows named "Trial flow bot <stamp>" in the tenant; the widget goes back to its flow at the end.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/flow-bot-trial');
const endpointName = process.env.BOT_TRIAL_ENDPOINT ?? 'Sample services';

interface Automation {
  connections: { id: string; name: string; enabled: boolean; revision: number }[];
  participants: { id: string; name: string; kind: string; enabled: boolean; revision: number }[];
}

const practiceScript = {
  greeting: {
    status: 'continue',
    text: 'Trial practice: hello',
    quickReplies: ['Order status', 'Talk to a person'],
  },
  rules: [
    {
      match: ['order'],
      status: 'resolved',
      text: 'Trial practice: on the way',
      outputs: { intent: 'order_status' },
    },
  ],
  fallback: { status: 'continue', text: 'Trial practice: say order' },
};

/** The trial's bots, created once and switched on. */
async function trialBots(call: Call) {
  const list = (await call('GET', '/api/v1/flow-automation')) as Automation;
  const endpoint = list.connections.find((c) => c.name === endpointName);
  if (!endpoint) return undefined;
  if (!endpoint.enabled)
    await call('PATCH', `/api/v1/flow-automation/connections/${endpoint.id}`, {
      enabled: true,
      expectedRevision: endpoint.revision,
    });
  const ensure = async (name: string, body: Record<string, unknown>) => {
    const found = list.participants.find((p) => p.name === name);
    if (!found)
      return (
        (await call('POST', '/api/v1/flow-automation/participants', { name, ...body })) as {
          participant: { id: string };
        }
      ).participant.id;
    await call('PATCH', `/api/v1/flow-automation/participants/${found.id}`, {
      ...body,
      kind: undefined,
      enabled: true,
      expectedRevision: found.revision,
    });
    return found.id;
  };
  return {
    endpointId: endpoint.id,
    sampleBot: await ensure('Trial sample bot', {
      kind: 'EXTERNAL_HTTP',
      connectionId: endpoint.id,
    }),
    practiceBot: await ensure('Trial practice bot', { kind: 'SIMULATOR', script: practiceScript }),
  };
}

/** A run that stopped half way left a trial flow on a widget: those widgets go back to no flow. */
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

async function openWidget(browser: Browser, tenantId: string, widgetId: string) {
  const context = await browser.newContext({
    locale: 'th-TH',
    viewport: { width: 900, height: 760 },
    ignoreHTTPSErrors: true,
  });
  const visitor = await context.newPage();
  await visitor.goto(`${consoleOrigin}/api/v1/webchat/demo?tenant=${tenantId}&widget=${widgetId}`);
  await visitor
    .locator('button')
    .filter({ hasText: text('widget', 'launcher') })
    .click();
  const frame = visitor.frameLocator('iframe');
  const composer = frame.getByRole('textbox', { name: text('widget', 'composer.label') });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  const say = async (words: string) => {
    await composer.fill(words);
    await composer.press('Enter');
  };
  return { visitor, frame, say, close: () => context.close() };
}

const label = (value: string) => ({ en: value, th: value });
const end = (nodeId: string, words: string) => ({
  nodeId,
  type: 'END',
  config: { text: label(words) },
});

/**
 * Ends every chat the Agent still holds and saves its result, so a run (or one that failed halfway)
 * leaves no work behind on the shared Agent.
 */
async function closeChats(agent: Page) {
  const rooms = agent.getByRole('list', { name: th('workspace:chat.rooms') }).getByRole('button');
  const end = agent.getByRole('button', { name: th('workspace:chat.end') });
  const goWrapup = agent.getByRole('button', { name: th('workspace:chat.closed.goWrapup') });
  for (let i = 0; i < 6 && (await rooms.count()) > 0; i += 1) {
    await rooms.first().click();
    if (!(await goWrapup.count())) {
      // the first press asks, the second ends
      await end.click();
      await end.click();
    }
    await goWrapup.click({ timeout: 20_000 });
    // the wrap-up form sits in the side panel of the V3 shell, not in an article of its own
    const before = await rooms.count();
    await outcome(agent, 'assisted').first().click({ timeout: 20_000 });
    await agent.getByLabel(th('workspace:wrapup.note')).first().fill('Trial bot handoff closed');
    // exact: "go to wrap-up" also contains the words of the submit button
    await agent
      .getByRole('button', { name: th('workspace:wrapup.submit'), exact: true })
      .first()
      .click();
    await expect(rooms).toHaveCount(before - 1, { timeout: 20_000 });
  }
  await expect(rooms).toHaveCount(0, { timeout: 20_000 });
}

test('bot steps: outside bot answers now and late, the API step looks up, silence times out', async ({
  browser,
  page: agent,
}) => {
  test.setTimeout(600_000);
  mkdirSync(shots, { recursive: true });
  const shot = (page: Page, name: string) =>
    page.screenshot({ path: resolve(shots, `${name}.png`) });
  const stamp = Date.now().toString(36);

  const { admin, call, tenantId } = await adminSession(browser);
  const bots = await trialBots(call);
  test.skip(!bots, `no endpoint named "${endpointName}": see docs/solo-uat.md, section Flow bots`);
  const options = (await call('GET', '/api/v1/flows/options')) as {
    queues: { id: string; name: string }[];
    entries: Entry[];
  };
  const queue = options.queues.find((q) => /general/i.test(q.name)) ?? options.queues[0];
  const widget = options.entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.enabled);
  expect(queue, 'an active queue').toBeTruthy();
  expect(widget, 'an enabled Web Chat widget').toBeTruthy();
  await releaseTrialFlows(call, options.entries);

  await admin.goto(`${consoleOrigin}/?tenant=demo&view=flows&section=automation`);
  await expect(admin.getByText(endpointName, { exact: true })).toBeVisible({ timeout: 30_000 });
  await shot(admin, '01-console-automation');

  // ── the Agent (optional) is Ready before the widget changes ──
  await signIn(
    agent,
    `${workspaceOrigin}/?tenant=demo`,
    'agent1000@demo.local',
    agentPassword,
    th('dphone:embedAuth.signIn'),
  );
  let staffed = await agentReady(agent).catch(() => false);
  // a run that failed halfway may have left a chat with the Agent
  if (staffed) {
    await closeChats(agent);
    // closing a chat may leave the work session paused: be Ready again before the widget changes
    staffed = await agentReady(agent).catch(() => false);
  }

  const says = {
    done: 'Trial bot: order {{vars.orderId}} is {{vars.orderStatus}}',
    lookupFailed: 'Trial bot: the lookup failed',
    botFailed: 'Trial bot: the bot failed',
    botTimeout: 'Trial bot: the bot timed out',
    noAgent: 'Trial bot: handed over, nobody is free',
  };
  const document = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'orderId', type: 'string', label: 'Order', showToAgent: true, reportable: true },
      { key: 'orderStatus', type: 'string', label: 'Order status', showToAgent: true },
      { key: 'intent', type: 'string', label: 'Intent', showToAgent: true, reportable: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'bot',
        type: 'BOT',
        config: {
          participantId: bots!.sampleBot,
          outputs: [
            { name: 'orderId', var: 'orderId' },
            { name: 'intent', var: 'intent' },
          ],
          turnTimeoutSec: 10,
          idleTimeoutSec: 120,
          sessionTimeoutSec: 600,
          maxTurns: 10,
        },
      },
      {
        nodeId: 'lookup',
        type: 'API',
        config: {
          connectionId: bots!.endpointId,
          method: 'GET',
          path: '/orders/{{vars.orderId}}',
          timeoutMs: 2000,
          retries: 0,
          results: [{ path: 'order.status', var: 'orderStatus' }],
        },
      },
      { nodeId: 'toQueue', type: 'QUEUE', config: { queue: { value: queue!.id } } },
      end('done', says.done),
      end('lookupFailed', says.lookupFailed),
      end('botFailed', says.botFailed),
      end('botTimeout', says.botTimeout),
      end('noAgent', says.noAgent),
    ],
    edges: [
      ['start', 'next', 'bot'],
      ['bot', 'resolved', 'lookup'],
      ['bot', 'handoff', 'toQueue'],
      ['bot', 'failed', 'botFailed'],
      ['bot', 'timeout', 'botTimeout'],
      ['lookup', 'success', 'done'],
      ['lookup', 'failed', 'lookupFailed'],
      ['toQueue', 'failed', 'noAgent'],
    ].map(([source, portId, target], index) => ({
      edgeId: `e${index + 1}`,
      source: { nodeId: source, portId },
      target: { nodeId: target },
    })),
    settings: { fallbackNodeId: 'botFailed' },
    layout: {
      nodes: {
        start: { x: 0, y: 0 },
        bot: { x: 0, y: 140 },
        lookup: { x: -240, y: 300 },
        toQueue: { x: 0, y: 300 },
        botFailed: { x: 240, y: 300 },
        botTimeout: { x: 480, y: 300 },
        done: { x: -360, y: 460 },
        lookupFailed: { x: -120, y: 460 },
        noAgent: { x: 0, y: 460 },
      },
    },
  };
  const flow = (await call('POST', '/api/v1/flows', {
    name: `Trial flow bot ${stamp}`,
    description: 'Solo trial (flow-bot-trial.spec.ts)',
    family: 'CHAT',
    document,
  })) as { id: string };
  await call('POST', `/api/v1/flows/${flow.id}/publish`, { note: 'trial' });
  const before = widget!.flowId;
  await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
    expectedRevision: widget!.revision,
    flowId: flow.id,
  });

  try {
    await admin.goto(`${consoleOrigin}/?tenant=demo&view=flows&flow=${flow.id}`);
    await admin.waitForTimeout(3_000);
    await shot(admin, '02-console-designer');

    // ── A: an order number, a late answer through replyUrl, then "done": the API step looks it up ──
    const a = await openWidget(browser, tenantId, widget!.id);
    await a.say(`Hello ${stamp}`);
    await expect(a.frame.getByText(/บอตตัวอย่างพร้อมช่วย/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's greeting
    await a.say('12345');
    await expect(a.frame.getByText(/คำสั่งซื้อ 12345 จัดส่งแล้ว/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's answer
    await a.say('ตอบช้า'); // allow-thai: the sample bot's keyword
    await expect(a.frame.getByText(/คำตอบนี้มาทาง replyUrl/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the late answer
    await shot(a.visitor, '03-widget-late-answer');
    await a.say('จบ'); // allow-thai: the sample bot's keyword
    await expect(a.frame.getByText('Trial bot: order 12345 is SHIPPED')).toBeVisible({
      timeout: 30_000,
    });
    await shot(a.visitor, '04-widget-api-lookup');
    await a.close();

    // ── B: an order the service does not know: the API step's failed exit ──
    const b = await openWidget(browser, tenantId, widget!.id);
    await b.say(`Hello again ${stamp}`);
    await expect(b.frame.getByText(/บอตตัวอย่างพร้อมช่วย/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's greeting
    await b.say('000');
    await expect(b.frame.getByText(/คำสั่งซื้อ 000/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's answer
    await b.say('จบ'); // allow-thai: the sample bot's keyword
    await expect(b.frame.getByText(says.lookupFailed)).toBeVisible({ timeout: 30_000 });
    await shot(b.visitor, '05-widget-lookup-failed');
    await b.close();

    // ── C: the bot says nothing: the turn runs out ──
    const c = await openWidget(browser, tenantId, widget!.id);
    await c.say(`Quiet ${stamp}`);
    await expect(c.frame.getByText(/บอตตัวอย่างพร้อมช่วย/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's greeting
    await c.say('เงียบ'); // allow-thai: the sample bot's keyword
    // #1347: no answer before the endpoint's time runs out is a timeout, not a failure
    await expect(c.frame.getByText(says.botTimeout)).toBeVisible({ timeout: 60_000 });
    await expect(c.frame.getByText(says.botFailed)).toHaveCount(0);
    await shot(c.visitor, '06-widget-silent-bot');
    await c.close();

    // ── D: the customer asks for a person: the bot hands over with its summary ──
    const d = await openWidget(browser, tenantId, widget!.id);
    await d.say(`Person please ${stamp}`);
    await expect(d.frame.getByText(/บอตตัวอย่างพร้อมช่วย/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's greeting
    await d.say('คุยกับเจ้าหน้าที่'); // allow-thai: the sample bot's keyword
    await expect(d.frame.getByText(/กำลังส่งต่อให้เจ้าหน้าที่/)).toBeVisible({ timeout: 30_000 }); // allow-thai: the sample bot's answer
    if (!staffed) {
      await expect(
        d.frame.getByText(says.noAgent).or(d.frame.getByText(text('widget', 'waiting'))),
      ).toBeVisible({ timeout: 30_000 });
      await shot(d.visitor, '07-widget-handoff');
      test.info().annotations.push({
        type: 'skipped',
        description: 'the Agent part: agent1000 could not be Ready (no D-Phone online)',
      });
      return;
    }
    const offers = agent.getByRole('region', { name: th('workspace:chat.offer.region') });
    const accept = offers.getByRole('button', { name: th('workspace:chat.offer.accept') }).first();
    await expect(accept).toBeVisible({ timeout: 30_000 });
    await accept.click();
    const flowData = agent.getByRole('region', { name: th('workspace:chat.flow.title') });
    await expect(flowData).toContainText(th('workspace:chat.flow.handoff'));
    await expect(flowData).toContainText('customer: คุยกับเจ้าหน้าที่'); // allow-thai: the customer's words in the summary
    await expect(flowData).toContainText('customer_request');
    await flowData.scrollIntoViewIfNeeded();
    await flowData.screenshot({ path: resolve(shots, '08-workspace-handoff-summary.png') });
    await closeChats(agent);
    await agent
      .getByRole('button', { name: th('workspace:agentStatus.endWork') })
      .click({ timeout: 10_000 })
      .catch(() => undefined);
    await d.close();
  } finally {
    const current = (
      (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] }
    ).entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.id === widget!.id)!;
    await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
      expectedRevision: current.revision,
      flowId: before,
    });
  }
});

test('bot steps: the practice bot answers from its script', async ({ browser }) => {
  test.setTimeout(240_000);
  mkdirSync(shots, { recursive: true });
  const { call, tenantId } = await adminSession(browser);
  const bots = await trialBots(call);
  test.skip(!bots, `no endpoint named "${endpointName}": see docs/solo-uat.md, section Flow bots`);
  const options = (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] };
  const widget = options.entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.enabled);
  expect(widget, 'an enabled Web Chat widget').toBeTruthy();
  await releaseTrialFlows(call, options.entries);
  const stamp = Date.now().toString(36);
  const flow = (await call('POST', '/api/v1/flows', {
    name: `Trial flow bot practice ${stamp}`,
    description: 'Solo trial (flow-bot-trial.spec.ts)',
    family: 'CHAT',
    document: {
      schemaVersion: 'FLOW_AUTHORING_V1',
      family: 'CHAT',
      variables: [{ key: 'intent', type: 'string', label: 'Intent', showToAgent: true }],
      trigger: { nodeId: 'start', type: 'TRIGGER' },
      nodes: [
        {
          nodeId: 'bot',
          type: 'BOT',
          config: {
            participantId: bots!.practiceBot,
            outputs: [{ name: 'intent', var: 'intent' }],
            turnTimeoutSec: 10,
            idleTimeoutSec: 120,
            sessionTimeoutSec: 600,
            maxTurns: 5,
          },
        },
        end('done', 'Trial practice: done ({{vars.intent}})'),
        end('other', 'Trial practice: another exit'),
      ],
      edges: [
        ['start', 'next', 'bot'],
        ['bot', 'resolved', 'done'],
        ['bot', 'handoff', 'other'],
        ['bot', 'failed', 'other'],
        ['bot', 'timeout', 'other'],
      ].map(([source, portId, target], index) => ({
        edgeId: `e${index + 1}`,
        source: { nodeId: source, portId },
        target: { nodeId: target },
      })),
      settings: { fallbackNodeId: 'other' },
      layout: {
        nodes: {
          start: { x: 0, y: 0 },
          bot: { x: 0, y: 140 },
          done: { x: -160, y: 300 },
          other: { x: 160, y: 300 },
        },
      },
    },
  })) as { id: string };
  await call('POST', `/api/v1/flows/${flow.id}/publish`, { note: 'trial' });
  const before = widget!.flowId;
  await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
    expectedRevision: widget!.revision,
    flowId: flow.id,
  });
  try {
    const v = await openWidget(browser, tenantId, widget!.id);
    await v.say(`Practice ${stamp}`);
    await expect(v.frame.getByText('Trial practice: hello')).toBeVisible({ timeout: 30_000 });
    await v.frame.getByRole('button', { name: 'Order status', exact: true }).click();
    await expect(v.frame.getByText('Trial practice: done (order_status)')).toBeVisible({
      timeout: 30_000,
    });
    await v.visitor.screenshot({ path: resolve(shots, '09-widget-practice-bot.png') });
    await v.close();
  } finally {
    const current = (
      (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] }
    ).entries.find((e) => e.kind === 'WEBCHAT_WIDGET' && e.id === widget!.id)!;
    await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
      expectedRevision: current.revision,
      flowId: before,
    });
  }
});
