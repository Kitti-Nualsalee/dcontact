/**
 * Signs a local D-Phone desktop in as the trial Agent, so `flow-trial.spec.ts` can reach the Agent part
 * on a deployment where work rings on D-Phone (device-hub), without anyone at the machine.
 *
 * Start the app first, dev build only (apps/dphone-desktop, after `node scripts/build.mjs`):
 *   DPHONE_API_URL=<workspace origin> DPHONE_OIDC_ISSUER=<console origin>/auth/realms/dcontact \
 *   DPHONE_DEV_PRINT_LOGIN_URL=1 DPHONE_DEV_FAKE_MEDIA=1 \
 *   node_modules/.bin/electron . --remote-debugging-port=9333 --user-data-dir=<scratch dir> > <log> 2>&1
 * Then, from apps/workspace:
 *   WEBCHAT_TRIAL_AGENT_PASSWORD=... node e2e-real/dphone-sign-in.mjs <log> <scratch dir>
 * TRIAL_CDP_PORT names the debugging port of a second app (default 9333), WEBCHAT_TRIAL_AGENT its Agent.
 * It prints the deviceId the Hub gave the app: pass it to the trial as WEBCHAT_TRIAL_DEVICE.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

const [log, dataDir] = process.argv.slice(2);
const username = process.env.WEBCHAT_TRIAL_AGENT ?? 'agent1000@demo.local';
const password = process.env.WEBCHAT_TRIAL_AGENT_PASSWORD;
if (!log || !dataDir || !password)
  throw new Error(
    'usage: WEBCHAT_TRIAL_AGENT_PASSWORD=... node dphone-sign-in.mjs <log> <user data dir>',
  );

const app = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.TRIAL_CDP_PORT ?? 9333}`);
const page = app.contexts()[0].pages()[0];
// a sign-in still waiting from an earlier attempt is cancelled first
const cancel = page.getByRole('button', { name: /ยกเลิก|cancel/i }); // allow-thai: the app's own button text
if (await cancel.count()) {
  await cancel.click();
  await page.waitForTimeout(800);
}
const before = readFileSync(log, 'utf8').length;
const signInLabel = /sign in|เข้าสู่ระบบ/i; // allow-thai: the app's own button text
await page.getByRole('button').filter({ hasText: signInLabel }).first().click();
let url;
for (let i = 0; i < 40 && !url; i += 1) {
  await page.waitForTimeout(250);
  url = /DPHONE_LOGIN_URL (\S+)/.exec(readFileSync(log, 'utf8').slice(before))?.[1];
}
if (!url)
  throw new Error(
    'the app printed no sign-in URL: was it started with DPHONE_DEV_PRINT_LOGIN_URL=1?',
  );

const browser = await chromium.launch();
const login = await browser.newPage({ ignoreHTTPSErrors: true });
await login.goto(url);
await login.locator('#username').fill(username);
// the realm asks for the username first, then the password
if (!(await login.locator('#password').count())) {
  await login.locator('#kc-login').click();
  await login.locator('#password').waitFor({ timeout: 15_000 });
}
await login.locator('#password').fill(password);
await login.locator('#kc-login').click();
await login.waitForLoadState('load');
await browser.close();

// the server refuses Ready (VOICE_DEVICE_NOT_READY) until the app is online, SIP registered and has a mic:
// those three parts show "ok"; the fourth, Workspace, waits for the Agent to choose this device
await page
  .waitForFunction(
    () => document.querySelectorAll('.dpd-parts li[data-tone="ok"]').length >= 3,
    null,
    {
      timeout: 60_000,
    },
  )
  .catch(() => console.log('the app is signed in, but its line or mic is not ready yet'));
const settings = JSON.parse(readFileSync(resolve(dataDir, 'settings.json'), 'utf8'));
const device = Object.entries(settings.devices ?? {}).find(([key]) =>
  key.endsWith(`|${username}`),
)?.[1];
console.log(
  device ? `WEBCHAT_TRIAL_DEVICE=${device}` : 'signed in, but the Hub gave no deviceId yet',
);
await app.close().catch(() => undefined);
process.exit(device ? 0 : 1);
