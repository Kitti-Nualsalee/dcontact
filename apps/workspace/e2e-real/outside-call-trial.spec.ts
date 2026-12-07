import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { en, th } from '../e2e/catalog';
import { escapeRegExp, thRegExp } from '../e2e/locale-match';

/**
 * #1126 calls to and from outside numbers on UAT Solo, with the sim carrier's baresip phones as customers.
 * Steps (TRIAL_STEPS, comma separated): inbound = a customer calls and the Agent answers; link = during that call the
 * Agent finds the customer by a national number; preview = the Agent calls the next record of a new campaign and schedules a callback;
 * callback = the Agent calls that callback. Real calls and records on Solo: run with scripts/solo-call-trial.sh, not in CI.
 * The Agent's audio is fake media, so it proves that audio flows and not how it sounds.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/outside-call');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const workspace = need('TRIAL_WORKSPACE');
const console_ = need('TRIAL_CONSOLE');
const carrier = need('TRIAL_CARRIER_SSH');
const only = process.env.TRIAL_STEPS?.split(',') ?? ['inbound', 'link', 'preview', 'callback'];
const CUSTOMER = '0810000004';
const CUSTOMER_NAME = `Sim Customer ${CUSTOMER}`;

const ssh = (command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', carrier, command], { encoding: 'utf8' });
function phone(port: number, command: string, params?: string) {
  const json = JSON.stringify({ command, ...(params ? { params } : {}), token: 't' });
  return ssh(`printf '%s' '${json.length}:${json},' | timeout 2 nc 127.0.0.1 ${port} || true`);
}
/** peak and mean level of what the customer's phone heard in its last call */
const heard = (number: string) =>
  ssh(
    `sudo -n python3 -c "
import wave,array
w=wave.open('/var/lib/baresip-sim/${number}/last-call.wav');a=array.array('h',w.readframes(w.getnframes()))
print(round(len(a)/w.getframerate()/w.getnchannels(),1),'s peak',max(map(abs,a),default=0))"`,
  ).trim();

async function signIn(page: Page, url: string, user: string, password: string, button: RegExp) {
  await page.goto(url);
  await page.getByRole('button', { name: button }).first().click();
  await page.waitForURL(/\/realms\/dcontact\//);
  await page.locator('#username').fill(user);
  if (!(await page.locator('#password').isVisible())) await page.locator('#kc-login').click();
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await page.waitForURL((current) => current.origin === new URL(url).origin);
  const thai = page.getByRole('button', { name: 'ไทย', exact: true }); // allow-thai: the language name the shell shows
  await thai.waitFor({ timeout: 30_000 });
  if ((await thai.getAttribute('aria-pressed')) !== 'true') await thai.click();
}

/** RTP the Agent's browser got from the customer */
async function rtp(page: Page) {
  return page.evaluate(async () => {
    const out: Record<string, unknown>[] = [];
    for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) {
      if (pc.connectionState === 'closed') continue;
      for (const s of (await pc.getStats()).values())
        if (s.type === 'inbound-rtp')
          out.push({ packets: s.packetsReceived, lost: s.packetsLost, energy: s.totalAudioEnergy });
    }
    return out;
  });
}

test.setTimeout(480_000);
test.use({ actionTimeout: 20_000 });
test('outside numbers: inbound, callback and preview', async ({ page, browser }) => {
  mkdirSync(shots, { recursive: true });
  const result: Record<string, unknown> = {};
  const note = (key: string, value: unknown) => {
    result[key] = value;
    console.log(`[trial] ${key}: ${JSON.stringify(value)}`);
    writeFileSync(resolve(shots, 'result.json'), JSON.stringify(result, null, 2));
  };
  const shot = (name: string) => page.screenshot({ path: resolve(shots, `${name}.png`) });
  await page.addInitScript(() => {
    const w = window as unknown as { __pcs: RTCPeerConnection[] };
    w.__pcs = [];
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        w.__pcs.push(this);
      }
    };
  });
  page.on('response', async (response) => {
    if (response.status() < 400 || !response.url().includes('/api/')) return;
    const body = await response.text().catch(() => '');
    console.log(
      `[api] ${response.status()} ${new URL(response.url()).pathname} ${body.slice(0, 200)}`,
    );
  });

  await signIn(
    page,
    `${workspace}/?tenant=demo`,
    'agent1000@demo.local',
    need('TRIAL_AGENT_PASSWORD'),
    new RegExp(
      `^(${escapeRegExp(th('dphone:embedAuth.signIn'))}|${escapeRegExp(en('dphone:embedAuth.signIn'))})$`,
    ),
  );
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
  // the status page may draw after the work list and come back after a takeover
  await expect(async () => {
    if (await gate.isVisible()) {
      await gate.getByRole('radio', { name: /^Ready/ }).check({ timeout: 3_000 });
      await gate
        .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
        .click({ timeout: 3_000 });
    }
    await expect(gate).toHaveCount(0, { timeout: 10_000 });
    await expect(
      page
        .getByRole('button', { name: thRegExp('workspace:agentStatus.selectorLabel') })
        .or(
          page.getByRole('tab', {
            name: th('workspace:layout.inspector.tabs.wrapup'),
            exact: true,
          }),
        )
        .first(),
    ).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 90_000 });
  const dphone = page.getByRole('region', { name: 'dphone' });
  const status = dphone.getByRole('status', { name: 'dphone' });
  const selector = page.getByRole('button', {
    name: thRegExp('workspace:agentStatus.selectorLabel'),
  });
  async function ready() {
    await expect(async () => {
      if (await gate.isVisible()) {
        await gate.getByRole('radio', { name: /^Ready/ }).check({ timeout: 3_000 });
        await gate
          .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
          .click({ timeout: 3_000 });
      }
      if (!(await selector.innerText({ timeout: 5_000 })).includes('Ready')) {
        await selector.click({ timeout: 3_000 });
        await page.getByRole('option', { name: 'Ready', exact: true }).click({ timeout: 3_000 });
      }
      await expect(selector).toContainText(/^Ready/, { timeout: 8_000 });
      await expect(status).toHaveText(th('dphone:phase.READY'), { timeout: 8_000 });
    }).toPass({ timeout: 60_000 });
  }
  async function wrapUp(text: string) {
    await page
      .getByRole('tab', { name: th('workspace:layout.inspector.tabs.wrapup'), exact: true })
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    await expect(page.getByRole('heading', { name: th('workspace:wrapup.title') })).toBeVisible();
    await page
      .getByRole('button', {
        name: th(
          text.includes('left by') ? 'workspace:wrapup.followUp' : 'workspace:wrapup.assisted',
        ),
      })
      .click();
    await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill(text);
    await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
  }
  async function talk(name: string) {
    await page.waitForTimeout(8_000);
    note(`${name}.agentHears`, await rtp(page));
    await shot(`${name}-active`);
  }
  async function hangUp(name: string) {
    const button = dphone.getByRole('button', { name: th('dphone:hangup') });
    const connected = await button.isVisible();
    note(`${name}.stillConnected`, connected);
    if (connected) await button.click();
    await page.waitForTimeout(2_000);
    note(`${name}.customerHears`, heard(CUSTOMER));
  }
  async function schedule() {
    await page.locator('[role=tab][data-key="callback"]').click();
    const panel = page.locator('.aw-callback');
    const at = new Date(Date.now() + 130_000);
    const two = (n: number) => String(n).padStart(2, '0');
    await panel
      .getByLabel(th('workspace:callback.date'))
      .fill(`${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`);
    await panel
      .getByLabel(th('workspace:callback.time'))
      .fill(`${two(at.getHours())}:${two(at.getMinutes())}`);
    await panel.getByLabel(th('workspace:callback.note')).fill('Outside call trial');
    await shot('callback-form');
    await panel.getByRole('button', { name: th('workspace:callback.submit') }).click();
    const done = panel.getByText(th('workspace:callback.scheduled'));
    await expect(done.or(panel.getByRole('alert')).first()).toBeVisible();
    if (await panel.getByRole('alert').isVisible()) {
      note('callback.refused', await panel.getByRole('alert').innerText());
      await shot('callback-refused');
    }
    await expect(done).toBeVisible();
    note('callback.scheduled', true);
  }
  // work a failed run left behind
  const left = page.getByRole('button', { name: th('workspace:wrapup.assisted') });
  await page
    .getByRole('tab', { name: th('workspace:layout.inspector.tabs.wrapup'), exact: true })
    .click({ timeout: 4_000 })
    .catch(() => undefined);
  await left.waitFor({ timeout: 6_000 }).catch(() => undefined);
  if (await left.isVisible()) await wrapUp('Outside call trial: left by a failed run');
  await ready();
  note('ready', true);

  if (only.includes('inbound')) {
    const started = Date.now();
    phone(4504, 'dial', process.env.TRIAL_DID ?? '021000012');
    try {
      await expect(status).toHaveText(th('dphone:phase.RINGING'), { timeout: 60_000 });
      note('inbound.ringMs', Date.now() - started);
      await shot('inbound-ringing');
      await dphone.getByRole('button', { name: th('dphone:accept') }).click();
      await expect(status).toHaveText(th('dphone:phase.ACTIVE'));
      await talk('inbound');
      if (only.includes('link')) {
        const card = page.getByRole('region', { name: th('workspace:customer.title') });
        const reauth = card.getByRole('button', { name: th('workspace:customer.reauthenticate') });
        const query = card.getByRole('textbox', {
          name: th('workspace:customer.queryLabel.PHONE'),
          exact: true,
        });
        await expect(reauth.or(query).first()).toBeVisible();
        if (await reauth.isVisible()) {
          const answer = page.waitForResponse(/reauthenticate$/);
          await reauth.click();
          note('link.reauth', (await answer).status());
        }
        await query.fill('08100');
        await card
          .getByRole('button', { name: th('workspace:customer.search'), exact: true })
          .click();
        await expect(card.getByText(th('workspace:customer.queryInvalid.PHONE'))).toBeVisible();
        await expect(query).toBeFocused();
        note('link.invalidShown', true);
        await shot('link-invalid');
        await query.fill(CUSTOMER);
        await card
          .getByRole('button', { name: th('workspace:customer.search'), exact: true })
          .click();
        await card
          .getByRole('listitem')
          .filter({ hasText: CUSTOMER_NAME })
          .getByRole('button')
          .click();
        const confirm = card.getByRole('group', { name: th('workspace:customer.confirmTitle') });
        await confirm.getByRole('button').first().click();
        await expect(card.getByText(th('workspace:customer.saved'))).toBeVisible();
        note('link.card', await card.innerText());
        await shot('inbound-linked');
      }
      await hangUp('inbound');
    } finally {
      phone(4504, 'hangup');
    }
    await page
      .getByRole('tab', { name: th('workspace:layout.inspector.tabs.wrapup'), exact: true })
      .click()
      .catch(() => undefined);
    await wrapUp('Outside call trial: inbound');
    note('inbound.saved', true);
  }

  if (only.includes('preview')) {
    const campaign = await startCampaign(browser);
    try {
      await ready();
      await page.getByRole('tab', { name: th('workspace:layout.list.previewTab') }).click();
      for (let turn = 0; turn < 2; turn += 1) {
        await page.getByRole('button', { name: th('workspace:preview.take') }).click();
        const panel = page.locator('.aw-preview');
        const heading = await panel.getByRole('heading').first().innerText();
        note(`preview.take${turn}`, heading);
        if (!heading.startsWith('Sim Customer ')) {
          await panel.getByRole('button', { name: th('workspace:preview.release') }).click();
          throw new Error(`another campaign's customer came first: ${heading}`);
        }
        const response = page.waitForResponse(/preview\/records\/.*\/dial/);
        await panel
          .getByRole('button', { name: th('workspace:preview.dialLabel', { name: heading }) })
          .click();
        note(`preview.dial${turn}`, await (await response).json());
        if (heading !== CUSTOMER_NAME) {
          await shot('preview-blocked');
          continue;
        }
        await expect(
          page
            .getByRole('heading', { name: th('workspace:wrapup.title') })
            .or(dphone.getByRole('button', { name: th('dphone:hangup') }))
            .first(),
        ).toBeVisible({ timeout: 40_000 });
        await talk('preview');
        await schedule();
        await hangUp('preview');
        await wrapUp('Outside call trial: preview');
        note('preview.saved', true);
        await ready();
        await page.getByRole('tab', { name: th('workspace:layout.list.previewTab') }).click();
      }
    } finally {
      await campaign.end();
    }
  }
  if (only.includes('callback')) {
    await ready();
    await page.getByRole('tab', { name: th('workspace:layout.list.callbacksTab') }).click();
    const dial = page.getByRole('button', {
      name: th('workspace:callback.dialLabel', { name: CUSTOMER_NAME }),
    });
    await expect(dial).toBeEnabled({ timeout: 40_000 });
    await page.waitForTimeout(Number(process.env.TRIAL_CALLBACK_WAIT_MS ?? 100_000));
    await shot('callback-due');
    await dial.click();
    await expect(
      page
        .getByRole('heading', { name: th('workspace:wrapup.title') })
        .or(dphone.getByRole('button', { name: th('dphone:hangup') }))
        .first(),
    ).toBeVisible({ timeout: 40_000 });
    await talk('callback');
    await hangUp('callback');
    await wrapUp('Outside call trial: callback');
    note('callback.saved', true);
  }

  await selector.click();
  await page.getByRole('option', { name: 'Offline', exact: true }).click();
  await expect(selector).toContainText('Offline');
});

async function startCampaign(browser: Browser) {
  const context = await browser.newContext({ locale: 'th-TH', ignoreHTTPSErrors: true });
  const admin = await context.newPage();
  let authorization = '';
  admin.on('request', (request) => {
    const header = request.headers().authorization;
    if (header && request.url().includes('/api/')) authorization = header;
  });
  // the Console's sign-in button, in either language
  await signIn(
    admin,
    `${console_}/?tenant=demo`,
    'admin@demo.local',
    need('TRIAL_ADMIN_PASSWORD'),
    new RegExp(need('TRIAL_CONSOLE_SIGN_IN')),
  );
  await expect.poll(() => authorization, { timeout: 30_000 }).not.toBe('');
  const call = (method: string, path: string, body?: unknown) =>
    admin.evaluate(
      async ({ method, path, body, authorization }) => {
        const response = await fetch(`/api/v1/outbound/preview-campaigns${path}`, {
          method,
          headers: { authorization, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const json = await response.json();
        if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(json)}`);
        return json;
      },
      { method, path, body, authorization },
    );
  const list = (await call('GET', '')) as { items: Record<string, never>[] };
  const model = list.items[0] as unknown as Record<string, unknown>;
  const created = await call('POST', '', {
    ownerTeamId: model.ownerTeamId,
    queueId: model.queueId,
    name: `Outside call trial ${Date.now().toString(36)}`,
    purpose: 'SERVICE',
    windowDays: [1, 2, 3, 4, 5, 6, 7],
    windowFrom: '00:01',
    windowTo: '23:59',
    timezone: 'Asia/Bangkok',
    maxAttempts: 1,
    minGapMinutes: 5,
  });
  await call('POST', `/${created.id}/contacts`, {
    contactIds: need('TRIAL_CONTACT_IDS').split(','),
  });
  const running = await call('POST', `/${created.id}/status`, {
    status: 'RUNNING',
    expectedVersion: created.version,
  });
  return {
    async end() {
      await call('POST', `/${created.id}/status`, {
        status: 'COMPLETED',
        expectedVersion: running.version,
      });
      await context.close();
    },
  };
}
