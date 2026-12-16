import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type Page } from '@playwright/test';
import { th } from '../e2e/catalog';
import { escapeRegExp } from '../e2e/locale-match';

/** What the chat and voice flow trials share: the two sign-ins, the Agent's gate and the Admin's API calls. */
const here = dirname(fileURLToPath(import.meta.url));
export const workspaceOrigin = process.env.WEBCHAT_TRIAL_WORKSPACE ?? 'http://localhost:5173';
export const consoleOrigin = process.env.WEBCHAT_TRIAL_CONSOLE ?? 'http://localhost:5174';
/** dev realm passwords unless given; never printed */
export const adminPassword = process.env.WEBCHAT_TRIAL_ADMIN_PASSWORD ?? 'admin1234';
export const agentPassword = process.env.WEBCHAT_TRIAL_AGENT_PASSWORD ?? 'agent1234';

type Catalog = Record<string, unknown>;
const load = (path: string) => JSON.parse(readFileSync(resolve(here, path), 'utf8')) as Catalog;
const catalogs = {
  common: load('../../console/src/i18n/locales/th/common.json'),
  history: load('../../../packages/agent-pages/src/locales/th/history.json'),
  flows: load('../../console/src/i18n/locales/th/flows.json'),
  widget: load('../../../packages/webchat-widget/src/locales/th/widget.json'),
};
export function text(
  catalog: keyof typeof catalogs,
  key: string,
  values: Record<string, string> = {},
) {
  let node: unknown = catalogs[catalog];
  for (const part of key.split('.'))
    node = node && typeof node === 'object' ? (node as Catalog)[part] : undefined;
  if (typeof node !== 'string') throw new Error(`Missing catalog key: ${catalog}:${key}`);
  return node.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? '');
}

export async function signIn(
  page: Page,
  url: string,
  username: string,
  password: string,
  button: string,
) {
  await page.goto(url);
  await page.getByRole('button', { name: button }).first().click();
  await page.waitForURL(/\/realms\/dcontact\//);
  await page.locator('#username').fill(username);
  if (!(await page.locator('#password').isVisible())) await page.locator('#kc-login').click();
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await page.waitForURL((current) => current.origin === new URL(url).origin);
  await inThai(page);
}

/** The language of an account can arrive after the page has started, so this is checked after every load. */
export async function inThai(page: Page) {
  const thai = page.getByRole('button', { name: 'ไทย', exact: true }); // allow-thai: the language name the shell shows
  await thai.waitFor({ timeout: 30_000 });
  await expect(async () => {
    if ((await thai.getAttribute('aria-pressed')) !== 'true') await thai.click();
    await page.waitForTimeout(1_500);
    expect(await thai.getAttribute('aria-pressed')).toBe('true');
  }).toPass({ timeout: 20_000 });
}

/** The Agent holds the work session and is Ready, whatever a previous run left behind. */
export async function agentReady(page: Page): Promise<boolean> {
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

export interface Entry {
  kind: string;
  id: string;
  name: string;
  enabled: boolean;
  flowId: string | null;
  revision: number;
}

export type Call = (method: string, path: string, data?: unknown) => Promise<any>;

/** The Admin signed in to Console on the Flows page, and their API calls. */
export async function adminSession(browser: Browser) {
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
  // only a token of the page that stays counts: a call during the sign-in redirects would be cut off
  token = '';
  await admin.goto(flowsUrl);
  await expect(admin.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => token, { timeout: 30_000 }).not.toBe('');
  await admin.waitForLoadState('networkidle');

  // through the Admin's page: the deployment's host may only resolve inside the browser
  const call = async (method: string, path: string, data?: unknown) => {
    const result = await admin.evaluate(
      async ({ url, method, token, body, wav }) => {
        const response = await fetch(url, {
          method,
          headers: {
            authorization: token,
            'content-type': wav ? 'audio/wav' : 'application/json',
          },
          body: wav ? Uint8Array.from(atob(wav), (char) => char.charCodeAt(0)) : body,
        });
        return { ok: response.ok, status: response.status, text: await response.text() };
      },
      {
        url: `${consoleOrigin}${path}`,
        method,
        token,
        // a Buffer is a WAV file
        wav: Buffer.isBuffer(data) ? data.toString('base64') : undefined,
        body: data === undefined || Buffer.isBuffer(data) ? undefined : JSON.stringify(data),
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
