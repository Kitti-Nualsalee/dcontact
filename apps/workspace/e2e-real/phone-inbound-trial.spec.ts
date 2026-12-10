import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type Page } from '@playwright/test';
import { en, th } from '../e2e/catalog';
import { escapeRegExp } from '../e2e/locale-match';

/**
 * #1112 Phone step 3 on UAT Solo: the sim carrier's baresip customer 0810000004 calls the Phone number 021000013
 * (voice edge route 3000 -> agent1000 in phone_inbound_routes). agent1000 is signed in to Workspace (not Ready) with
 * the D-Phone desktop (DevTools on TRIAL_DPHONE_CDP, default port 9333). Checked on screen and in phone_calls:
 * answer on the D-Phone and hang up from Workspace, decline on the D-Phone, decline from Workspace, the caller hangs
 * up while ringing, nobody answers, and a Ready Agent is busy for Phone.
 * Real calls on Solo: run with `scripts/solo-phone-trial.sh phone-inbound-trial`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/phone-inbound');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const workspace = need('TRIAL_WORKSPACE');
const carrier = need('TRIAL_CARRIER_SSH');
const CALLER = process.env.TRIAL_PHONE_CALLER ?? '0810000004';
const PHONE_NUMBER = process.env.TRIAL_PHONE_INBOUND_NUMBER ?? '021000013';
const either = (key: string, values?: Record<string, string>) =>
  new RegExp(`^(${escapeRegExp(th(key, values))}|${escapeRegExp(en(key, values))})$`);
const contains = (key: string) => new RegExp(`${escapeRegExp(th(key))}|${escapeRegExp(en(key))}`);

const ssh = (command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', carrier, command], { encoding: 'utf8' }).trim();
/** a command to the caller's baresip (ctrl_tcp, port 450<last digit>) */
const caller = (command: string, params?: string) =>
  ssh(
    `python3 -c "
import socket,json
b=json.dumps({'command':'${command}'${params ? `,'params':'${params}'` : ''}}).encode();s=socket.create_connection(('127.0.0.1',450${CALLER.slice(-1)}))
s.sendall(str(len(b)).encode()+b':'+b+b',');s.settimeout(3);print(s.recv(200))"`,
  );
/** length and peak level of what the caller heard in its last call */
const heard = () =>
  ssh(
    `sudo -n python3 -c "
import wave,array
w=wave.open('/var/lib/baresip-sim/${CALLER}/last-call.wav');a=array.array('h',w.readframes(w.getnframes()))
print(round(len(a)/w.getframerate()/w.getnchannels(),1),'s peak',max(map(abs,a),default=0))"`,
  );
/** the latest incoming Phone call of the tenant, as status|ended_by|hangup_cause|failure_reason|answered|device */
const latest = (after: string) =>
  ssh(
    `sudo -n -u postgres psql -d dcontact -Atc "SELECT id, status, coalesce(ended_by,''), coalesce(hangup_cause,''), coalesce(failure_reason,''), answered_at IS NOT NULL, device_answered_at IS NOT NULL FROM phone_calls WHERE direction = 'INBOUND' AND created_at > '${after.replace(/[^0-9 :.+-]/g, '')}' ORDER BY created_at DESC LIMIT 1"`,
  );
const now = () => ssh(`sudo -n -u postgres psql -d dcontact -Atc "SELECT clock_timestamp()"`);

test.setTimeout(900_000);
test.use({ actionTimeout: 20_000 });

async function signIn(page: Page) {
  await page.goto(`${workspace}/?tenant=demo`);
  await page
    .getByRole('button', { name: either('dphone:embedAuth.signIn') })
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
  // a status other than Ready keeps customer offers away from the trial
  await expect(async () => {
    if (await gate.isVisible()) {
      await gate.getByRole('radio').first().check({ timeout: 3_000 });
      await gate
        .getByRole('button', { name: th('workspace:agentStatus.gate.enter') })
        .click({ timeout: 3_000 });
    }
    await expect(gate).toHaveCount(0, { timeout: 10_000 });
  }).toPass({ timeout: 90_000 });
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
}

test('Phone number: incoming calls ring the user, decline, miss, and wait for customer work', async ({
  page,
}) => {
  mkdirSync(shots, { recursive: true });
  const result: Record<string, unknown> = {};
  const note = (key: string, value: unknown) => {
    result[key] = value;
    console.log(`[trial] ${key}: ${JSON.stringify(value)}`);
    writeFileSync(resolve(shots, 'result.json'), JSON.stringify(result, null, 2));
  };
  await signIn(page);
  note('device', 'ready');
  await page
    .getByRole('link', { name: either('common:navigation.areas.phone') })
    .first()
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: either('workspace:phone.title') }),
  ).toBeVisible();

  const cdp = await chromium.connectOverCDP(
    process.env.TRIAL_DPHONE_CDP ?? 'http://127.0.0.1:9333',
  );
  const app = cdp.contexts()[0].pages()[0];
  // the D-Phone registers its line a moment after Workspace selects it; a call before that finds nobody
  // a new Workspace takes the work session over and the D-Phone of the old one is let go, while Workspace may still
  // show it ready for a moment: select it again until this session holds a live SIP credential
  const liveCredentials = () =>
    ssh(
      `sudo -n -u postgres psql -d dcontact -Atc "SELECT count(*) FROM agent_sip_credentials c JOIN agent_work_session_leases l ON l.id = c.work_session_lease_id WHERE c.extension = '1000' AND c.revoked_at IS NULL AND l.released_at IS NULL AND l.expires_at > now()"`,
    );
  await page
    .getByRole('link', { name: either('common:navigation.areas.workspace') })
    .first()
    .click();
  const use = page
    .getByRole('listitem')
    .filter({ hasText: /D-Phone macOS/ })
    .getByRole('button', {
      name: new RegExp(
        `^(${escapeRegExp(th('dphone:deviceHub.use'))}|${escapeRegExp(th('dphone:deviceHub.switch'))})$`,
      ),
    });
  await expect(async () => {
    if (await use.isEnabled().catch(() => false)) await use.click({ timeout: 3_000 });
    expect(liveCredentials()).toBe('1');
  }).toPass({ timeout: 120_000, intervals: [3_000] });
  await page
    .getByRole('link', { name: either('common:navigation.areas.phone') })
    .first()
    .click();
  await expect(app.locator('body')).toContainText(/Line\s*Ready/, { timeout: 90_000 });
  await app.waitForTimeout(3_000);
  const answer = app.getByRole('button', { name: /^Answer$/ }).first();
  const devDecline = app.getByRole('button', { name: /^Decline$/ }).first();
  const status = page.locator('.phone-current-status');
  const stateIs = (state: string, timeout = 30_000) =>
    expect(status).toContainText(contains(`workspace:phone.state.${state}`), { timeout });
  const close = async () => {
    const button = page.getByRole('button', { name: either('workspace:phone.close') });
    if (await button.isVisible()) await button.click();
  };
  /** the caller dials the Phone number; resolves when the D-Phone and Workspace show it */
  const ring = async () => {
    await close();
    const after = now();
    const started = Date.now();
    caller('dial', PHONE_NUMBER);
    await expect(answer).toBeVisible({ timeout: 30_000 });
    const ringMs = Date.now() - started;
    // an incoming call carries no badge: the hint says what to do
    await expect(status).toContainText(contains('workspace:phone.hint.incoming'));
    await expect(page.locator('.phone-current')).toContainText(CALLER.slice(-4));
    return { after, ringMs };
  };
  const settle = async (after: string, expected: RegExp) => {
    await expect.poll(() => latest(after), { timeout: 45_000 }).toMatch(expected);
    return latest(after);
  };

  const area = async (name: 'workspace' | 'phone') =>
    page
      .getByRole('link', { name: either(`common:navigation.areas.${name}`) })
      .first()
      .click();
  /** the Agent opens for calls (Solo shows the readiness panel); returns the server's answer */
  const openForCalls = async () => {
    await area('workspace');
    const response = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/v1/workspace/agent/availability') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: either('workspace:availability.open') }).click();
    const answer = await response;
    const body = (await answer.json().catch(() => ({}))) as { code?: string; state?: string };
    return `${answer.status()} ${body.code ?? body.state ?? ''}`.trim();
  };

  // 1. answer on the D-Phone, talk, hang up from Workspace
  const first = await ring();
  note('1.ringMs', first.ringMs);
  await page.screenshot({ path: resolve(shots, '1-incoming.png') });
  await app.screenshot({ path: resolve(shots, '1-dphone-incoming.png') });
  await answer.click();
  await stateIs('active');
  await page.waitForTimeout(8_000);
  await page.screenshot({ path: resolve(shots, '1-active.png') });
  // customer work waits for the Phone call: Ready is refused while on it
  const refused = await openForCalls();
  note('1.readyDuringCall', refused);
  expect(refused).toBe('409 PHONE_CALL_ACTIVE');
  await page.screenshot({ path: resolve(shots, '1-ready-refused.png') });
  await area('phone');
  await stateIs('active');
  await page.getByRole('button', { name: either('workspace:phone.hangup') }).click();
  await stateIs('completed');
  note('1.row', await settle(first.after, /\|ENDED\|USER\|.*\|t\|t$/));
  note('1.callerHeard', heard());

  // 2. decline on the D-Phone: the caller hears busy
  const second = await ring();
  await devDecline.click();
  await stateIs('declined');
  note('2.row', await settle(second.after, /\|ENDED\|USER\|.*\|f\|f$/));

  // 3. decline from Workspace
  const third = await ring();
  await page.getByRole('button', { name: either('workspace:phone.decline') }).click();
  await stateIs('declined');
  await expect(answer).toBeHidden({ timeout: 15_000 });
  note('3.row', await settle(third.after, /\|ENDED\|USER\|.*\|f\|f$/));

  // 4. the caller hangs up while the D-Phone rings
  const fourth = await ring();
  await page.waitForTimeout(3_000);
  caller('hangup');
  await stateIs('missed');
  await expect(answer).toBeHidden({ timeout: 15_000 });
  note('4.row', await settle(fourth.after, /\|ENDED\|REMOTE\|.*\|f\|f$/));

  // 5. nobody answers: the D-Phone stops after 30 seconds
  const fifth = await ring();
  await stateIs('missed', 60_000);
  await expect(answer).toBeHidden({ timeout: 15_000 });
  note('5.row', await settle(fifth.after, /\|ENDED\|SYSTEM\|.*\|f\|f$/));
  caller('hangup');

  await close();
  await page.screenshot({ path: resolve(shots, 'history.png'), fullPage: true });
  await expect(page.getByRole('row').nth(1)).toContainText(
    contains('workspace:phone.state.missed'),
  );

  // 6. a Ready Agent is kept for customer work: the caller hears busy and the D-Phone never rings
  note('6.ready', await openForCalls());
  const sixthAfter = now();
  caller('dial', PHONE_NUMBER);
  note('6.row', await settle(sixthAfter, /\|FAILED\|\|.*\|BUSY\|f\|f$/));
  await expect(answer).toBeHidden();
  caller('hangup');
  // closing Workspace ends the work session, which takes the Agent offline
  await cdp.close().catch(() => undefined);
});
