import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { en, th } from '../e2e/catalog';
import { escapeRegExp } from '../e2e/locale-match';

/**
 * #1112 Phone step 1 on UAT Solo: agent1000 asks the API to call a number, its D-Phone rings first and, once
 * answered, the sim carrier's baresip customer 0810000004 is bridged in. Solo runs Workspace in device-hub mode, so a
 * D-Phone desktop signed in as agent1000 must be running with DevTools on TRIAL_DPHONE_CDP (default port 9333). Also checks that a repeated request
 * gives the same call and that a number under DNC is refused. Real calls on Solo: run with scripts/solo-phone-trial.sh.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/phone-call');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const workspace = need('TRIAL_WORKSPACE');
const carrier = need('TRIAL_CARRIER_SSH');
const CUSTOMER = process.env.TRIAL_PHONE_NUMBER ?? '0810000004';
const BLOCKED = process.env.TRIAL_PHONE_BLOCKED_NUMBER ?? '0810000005';
const run = Date.now().toString(36);

const ssh = (command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', carrier, command], { encoding: 'utf8' });
/** length and peak level of what the customer's phone heard in its last call */
const heard = (number: string) =>
  ssh(
    `sudo -n python3 -c "
import wave,array
w=wave.open('/var/lib/baresip-sim/${number}/last-call.wav');a=array.array('h',w.readframes(w.getnframes()))
print(round(len(a)/w.getframerate()/w.getnchannels(),1),'s peak',max(map(abs,a),default=0))"`,
  ).trim();

test.setTimeout(300_000);
test.use({ actionTimeout: 20_000 });

test('Phone: one call per request, through the user phone first', async ({ page }) => {
  mkdirSync(shots, { recursive: true });
  const result: Record<string, unknown> = {};
  const note = (key: string, value: unknown) => {
    result[key] = value;
    console.log(`[trial] ${key}: ${JSON.stringify(value)}`);
    writeFileSync(resolve(shots, 'result.json'), JSON.stringify(result, null, 2));
  };
  let bearer: string | undefined;
  page.on('request', (request) => {
    const header = request.headers().authorization;
    if (header?.startsWith('Bearer ') && request.url().startsWith(workspace)) bearer = header;
  });

  await page.goto(`${workspace}/?tenant=demo`);
  await page
    .getByRole('button', {
      name: new RegExp(
        `^(${escapeRegExp(th('dphone:embedAuth.signIn'))}|${escapeRegExp(en('dphone:embedAuth.signIn'))})$`,
      ),
    })
    .first()
    .click();
  await page.waitForURL(/\/realms\/dcontact\//);
  await page.locator('#username').fill('agent1000@demo.local');
  if (!(await page.locator('#password').isVisible())) await page.locator('#kc-login').click();
  await page.locator('#password').fill(need('TRIAL_AGENT_PASSWORD'));
  await page.locator('#kc-login').click();
  await page.waitForURL((current) => current.origin === new URL(workspace).origin);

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
  // the Phone call does not need Ready; a status other than Ready keeps customer offers away
  await expect(async () => {
    if (await gate.isVisible()) {
      await gate.getByRole('radio').first().check({ timeout: 3_000 });
      await gate
        .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
        .click({ timeout: 3_000 });
    }
    await expect(gate).toHaveCount(0, { timeout: 10_000 });
  }).toPass({ timeout: 90_000 });
  // device-hub mode: this Workspace picks the D-Phone desktop as agent1000's phone
  const device = page.getByRole('listitem').filter({ hasText: /D-Phone macOS/ });
  const use = device.getByRole('button', {
    name: new RegExp(
      `^(${escapeRegExp(th('dphone:deviceHub.use'))}|${escapeRegExp(th('dphone:deviceHub.switch'))})$`,
    ),
  });
  await expect(async () => {
    if (await use.isVisible()) await use.click({ timeout: 3_000 });
    await expect(page.getByText(th('dphone:deviceHub.readiness.READY')).first()).toBeVisible({
      timeout: 5_000,
    });
  }).toPass({ timeout: 90_000 });
  note('device', 'ready');
  await page.screenshot({ path: resolve(shots, 'device-ready.png') });
  await expect.poll(() => bearer, { timeout: 30_000 }).toBeTruthy();

  const call = (number: string, clientRequestId: string) =>
    page.evaluate(
      async ({ url, authorization, body }) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { http: response.status, body: await response.json().catch(() => null) };
      },
      {
        url: `${workspace}/api/v1/phone/calls`,
        authorization: bearer!,
        body: { number, clientRequestId },
      },
    );

  // a number under DNC never rings anything
  const blocked = await call(BLOCKED, `trial-${run}-blocked`);
  note('blocked', blocked);
  expect(blocked.body?.status).toBe('blocked');

  // the same request twice is one call
  const started = Date.now();
  const first = await call(CUSTOMER, `trial-${run}-call`);
  const again = await call(CUSTOMER, `trial-${run}-call`);
  note('first', first);
  note('again', again);
  expect(first.body?.status).toBe('dialing');
  expect(again.body?.callId).toBe(first.body?.callId);

  const cdp = await chromium.connectOverCDP(
    process.env.TRIAL_DPHONE_CDP ?? 'http://127.0.0.1:9333',
  );
  const app = cdp.contexts()[0].pages()[0];
  const answer = app.getByRole('button', { name: /^(Answer|รับสาย)$/ });
  await expect(answer.first()).toBeVisible({ timeout: 30_000 });
  note('deviceRingMs', Date.now() - started);
  await app.screenshot({ path: resolve(shots, 'dphone-ringing.png') });
  await answer.first().click();
  const hangup = app.getByRole('button', { name: /^(Hang up|วางสาย)$/ });
  await expect(hangup.first()).toBeVisible({ timeout: 10_000 });
  note('answered', true);
  await app.waitForTimeout(10_000);
  await app.screenshot({ path: resolve(shots, 'dphone-active.png') });
  note('stillConnected', await hangup.first().isVisible());
  if (await hangup.first().isVisible()) await hangup.first().click();
  await app.waitForTimeout(3_000);
  note('customerHears', heard(CUSTOMER));
  await cdp.close().catch(() => undefined);
});
