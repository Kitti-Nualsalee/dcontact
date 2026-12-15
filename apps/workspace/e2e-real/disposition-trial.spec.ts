import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { th } from '../e2e/catalog';
import { escapeRegExp } from '../e2e/locale-match';
import {
  adminSession,
  agentPassword,
  agentReady,
  consoleOrigin,
  signIn,
  text,
  workspaceOrigin,
  type Entry,
} from './flow-trial-helpers';

/**
 * #1236 tenant dispositions on the real stack (`DISPOSITIONS=on`, `WEBCHAT=on`):
 *
 * the Admin adds a disposition and a set in Console and binds the set to the queue of the first enabled
 * Web Chat widget → a visitor writes, agent1000 takes the chat and is offered that set → the Agent saves
 * the new disposition → the queue goes back to its own setting, the set is deleted and the disposition is
 * disabled → the history still shows the recorded name.
 *
 * A trial tool, not acceptance. It leaves one disabled disposition, TRIAL_REFUND, and uses it again on the
 * next run. Where work rings on D-Phone it needs WEBCHAT_TRIAL_DEVICE (see `dphone-sign-in.mjs`).
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/disposition-trial');
const catalog = JSON.parse(
  readFileSync(resolve(here, '../../console/src/i18n/locales/th/dispositions.json'), 'utf8'),
) as Record<string, unknown>;
/** a key of the Console's `dispositions` catalog, in Thai */
function label(key: string, values: Record<string, string> = {}) {
  let node: unknown = catalog;
  for (const part of key.split('.')) node = (node as Record<string, unknown>)?.[part];
  if (typeof node !== 'string') throw new Error(`Missing catalog key: dispositions:${key}`);
  return node.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? '');
}

const CODE = 'TRIAL_REFUND';
const NAME_TH = 'ทดลอง: ขอคืนเงิน'; // allow-thai: the Thai name of the trial disposition
const CATEGORY = 'Trial';
const SET = 'Trial set';

interface Item {
  id: string;
  code: string;
  nameTh: string;
  nameEn: string;
  category: string | null;
  outcomeKind: string;
  enabled: boolean;
  updatedAt: string;
}
interface Listed {
  dispositions: Item[];
  sets: { id: string; name: string; isDefault: boolean; updatedAt: string }[];
  queues: {
    queueId: string;
    name: string;
    setId: string | null;
    required: boolean;
    defaultDispositionId: string | null;
    updatedAt: string | null;
  }[];
}

test('an Agent is offered the set of the queue and the history keeps the recorded name', async ({
  browser,
  page: agent,
}) => {
  test.setTimeout(360_000);
  mkdirSync(shots, { recursive: true });
  const shot = (page: Page, name: string) =>
    page.screenshot({ path: resolve(shots, `${name}.png`) });
  const stamp = Date.now().toString(36);

  const { admin, call, tenantId } = await adminSession(browser);
  const list = () => call('GET', '/api/v1/dispositions') as Promise<Listed>;
  const widgetsOf = async () =>
    ((await call('GET', '/api/v1/flows/options')) as { entries: Entry[] }).entries;
  const widget = (await widgetsOf()).find((e) => e.kind === 'WEBCHAT_WIDGET' && e.enabled);
  expect(widget, 'an enabled Web Chat widget').toBeTruthy();
  const settings = (await call('GET', '/api/v1/webchat/widgets')) as {
    widgets: { id: string; queueId: string; queueName: string }[];
  };
  const { queueId, queueName } = settings.widgets.find((w) => w.id === widget!.id)!;
  const original = (await list()).queues.find((q) => q.queueId === queueId)!;

  const updateItem = async (enabled: boolean) => {
    const item = (await list()).dispositions.find((d) => d.code === CODE);
    if (!item || item.enabled === enabled) return;
    await call('PUT', `/api/v1/dispositions/${item.id}`, {
      nameTh: item.nameTh,
      nameEn: item.nameEn,
      category: item.category,
      outcomeKind: item.outcomeKind,
      enabled,
      expectedUpdatedAt: item.updatedAt,
    });
  };
  const restore = async () => {
    const now = await list();
    const queue = now.queues.find((q) => q.queueId === queueId)!;
    const set = now.sets.find((s) => s.name === SET);
    if (set && queue.setId === set.id)
      await call('PUT', `/api/v1/dispositions/queues/${queueId}`, {
        setId: original.setId === set.id ? null : original.setId,
        required: original.required,
        defaultDispositionId: original.defaultDispositionId,
        expectedUpdatedAt: queue.updatedAt,
      });
    if (set) await call('DELETE', `/api/v1/dispositions/sets/${set.id}`);
    await updateItem(false);
  };
  // what a run that stopped half way left behind
  await restore();
  await updateItem(true);

  let staffed = false;
  try {
    // ── Console: the disposition, the set and the queue ──
    await admin.goto(`${consoleOrigin}/?tenant=demo&view=dispositions`);
    await expect(admin.getByRole('heading', { level: 1, name: label('title') })).toBeVisible();
    const save = admin.getByRole('button', { name: label('save'), exact: true });
    if (!(await list()).dispositions.some((d) => d.code === CODE)) {
      await admin.getByRole('button', { name: label('items.add') }).click();
      await admin.getByLabel(label('items.codeLabel'), { exact: true }).fill(CODE);
      await admin.getByLabel(label('items.nameThLabel')).fill(NAME_TH);
      await admin.getByLabel(label('items.nameEnLabel')).fill('Trial: refund asked');
      await admin.getByLabel(label('items.categoryLabel'), { exact: true }).fill(CATEGORY);
      await save.click();
      await expect(admin.getByText(label('items.saved', { name: NAME_TH }))).toBeVisible();
    }
    await shot(admin, '01-console-dispositions');

    await admin.getByRole('tab', { name: label('tabs.sets') }).click();
    await admin.getByRole('button', { name: label('sets.add') }).click();
    await admin.getByLabel(label('sets.nameLabel')).fill(SET);
    for (const name of [`${CATEGORY} › ${NAME_TH}`, label('outcomeKind.CUSTOMER_ASSISTED')]) {
      await admin
        .getByRole('button', { name: new RegExp(escapeRegExp(label('sets.addItemLabel'))) })
        .click();
      await admin.getByRole('option', { name, exact: true }).click();
      await admin.getByRole('button', { name: label('sets.addItem'), exact: true }).click();
    }
    await shot(admin, '02-console-set');
    await save.click();
    await expect(admin.getByText(label('sets.saved', { name: SET }))).toBeVisible();

    await admin.getByRole('tab', { name: label('tabs.queues') }).click();
    const row = admin
      .getByRole('grid', { name: label('queues.list') })
      .getByRole('row')
      .filter({ hasText: queueName });
    await row
      .getByRole('button', {
        name: new RegExp(escapeRegExp(label('queues.setOf', { name: queueName }))),
      })
      .click();
    await admin.getByRole('option', { name: SET, exact: true }).click();
    await row.getByRole('button', { name: label('queues.saveOf', { name: queueName }) }).click();
    await expect(admin.getByText(label('queues.saved', { name: queueName }))).toBeVisible();
    await shot(admin, '03-console-queue');

    // ── the Agent is Ready; a visitor writes ──
    await signIn(
      agent,
      `${workspaceOrigin}/?tenant=demo`,
      'agent1000@demo.local',
      agentPassword,
      th('dphone:embedAuth.signIn'),
    );
    staffed = await agentReady(agent);
    expect(staffed, 'agent1000 is Ready (WEBCHAT_TRIAL_DEVICE names an online D-Phone)').toBe(true);
    // the widget goes straight to its queue for this run
    if (widget!.flowId)
      await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
        expectedRevision: widget!.revision,
        flowId: null,
      });
    const visitorContext = await browser.newContext({
      locale: 'th-TH',
      viewport: { width: 900, height: 760 },
      ignoreHTTPSErrors: true,
    });
    const visitor = await visitorContext.newPage();
    await visitor.goto(
      `${consoleOrigin}/api/v1/webchat/demo?tenant=${tenantId}&widget=${widget!.id}`,
    );
    await visitor
      .locator('button')
      .filter({ hasText: text('widget', 'launcher') })
      .click();
    const frame = visitor.frameLocator('iframe');
    const composer = frame.getByRole('textbox', { name: text('widget', 'composer.label') });
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    await composer.fill(`Refund please ${stamp}`);
    await composer.press('Enter');
    const accept = agent
      .getByRole('region', { name: th('workspace:chat.offer.region') })
      .getByRole('button', { name: th('workspace:chat.offer.accept') })
      .first();
    await expect(accept).toBeVisible({ timeout: 30_000 });
    await accept.click();
    await expect(agent.getByRole('log')).toContainText(`Refund please ${stamp}`);

    // ── the visitor ends the chat; the Agent is offered the queue's set and nothing else ──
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
    const radios = wrapup.getByRole('radio');
    await expect(radios).toHaveCount(2);
    await expect(wrapup).toContainText(CATEGORY);
    await wrapup.getByRole('radio', { name: NAME_TH }).check({ force: true });
    await wrapup.getByLabel(th('workspace:wrapup.note')).fill(`Disposition trial ${stamp}`);
    await shot(agent, '04-workspace-wrapup');
    await wrapup.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    await expect(agent.getByText(th('workspace:chat.capacity', { count: 0, max: 3 }))).toBeVisible({
      timeout: 20_000,
    });
    await visitorContext.close();
  } finally {
    if (staffed)
      await agent
        .getByRole('button', { name: th('workspace:agentStatus.endWork') })
        .click({ timeout: 10_000 })
        .catch(() => console.log('the Agent may still be Ready: end the work in the Workspace'));
    const bound = (await widgetsOf()).find((e) => e.id === widget!.id)!;
    if (bound.flowId !== widget!.flowId)
      await call('PUT', `/api/v1/flows/entries/WEBCHAT_WIDGET/${widget!.id}`, {
        expectedRevision: bound.revision,
        flowId: widget!.flowId,
      });
    await restore();
  }

  // ── the disposition is disabled and in no set; the history still names it ──
  const after = await list();
  expect(after.dispositions.find((d) => d.code === CODE)!.enabled).toBe(false);
  await admin.goto(`${consoleOrigin}/?tenant=demo&view=team-history&channel=WEBCHAT`);
  await expect(admin.getByRole('row').filter({ hasText: NAME_TH }).first()).toBeVisible({
    timeout: 20_000,
  });
  await shot(admin, '05-console-team-history');
});
