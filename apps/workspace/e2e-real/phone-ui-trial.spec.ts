import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type Page } from '@playwright/test';
import { en, th } from '../e2e/catalog';
import { escapeRegExp } from '../e2e/locale-match';

/**
 * #1112 Phone step 2 on UAT Solo, from the Phone area of Workspace: agent1000 dials the sim carrier's baresip customer
 * 0810000004, answers on the D-Phone desktop (DevTools on TRIAL_DPHONE_CDP, default port 9333) and the outcome is
 * checked on screen and in phone_calls: hang up from Workspace, the customer hangs up, hang up on the D-Phone, decline
 * on the D-Phone, and hang up from Workspace while the D-Phone rings. Calls again come from the history row.
 * Real calls on Solo: run with `scripts/solo-phone-trial.sh phone-ui-trial`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/phone-ui');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const workspace = need('TRIAL_WORKSPACE');
const carrier = need('TRIAL_CARRIER_SSH');
const CUSTOMER = process.env.TRIAL_PHONE_NUMBER ?? '0810000004';
const either = (key: string, values?: Record<string, string>) =>
  new RegExp(`^(${escapeRegExp(th(key, values))}|${escapeRegExp(en(key, values))})$`);
/** the text of a key in either language, anywhere in an element */
const contains = (key: string) => new RegExp(`${escapeRegExp(th(key))}|${escapeRegExp(en(key))}`);

const ssh = (command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', carrier, command], { encoding: 'utf8' }).trim();
/** length and peak level of what the customer's phone heard in its last call */
const heard = () =>
  ssh(
    `sudo -n python3 -c "
import wave,array
w=wave.open('/var/lib/baresip-sim/${CUSTOMER}/last-call.wav');a=array.array('h',w.readframes(w.getnframes()))
print(round(len(a)/w.getframerate()/w.getnchannels(),1),'s peak',max(map(abs,a),default=0))"`,
  );
/** the customer's baresip hangs up (ctrl_tcp, port 450<last digit>) */
const customerHangsUp = () =>
  ssh(
    `python3 -c "
import socket,json
b=json.dumps({'command':'hangup'}).encode();s=socket.create_connection(('127.0.0.1',450${CUSTOMER.slice(-1)}))
s.sendall(str(len(b)).encode()+b':'+b+b',');s.settimeout(3);print(s.recv(200))"`,
  );
/** the stored outcome of a call (the data VM holds the database) */
const row = (callId: string) =>
  ssh(
    `sudo -n -u postgres psql -d dcontact -Atc "SELECT status, coalesce(ended_by,''), coalesce(hangup_cause,''), coalesce(failure_reason,''), answered_at IS NOT NULL, device_answered_at IS NOT NULL FROM phone_calls WHERE id = '${callId.replace(/[^0-9a-f-]/g, '')}'"`,
  );

test.setTimeout(600_000);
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

test('Phone area: talk, hang up either side, decline, cancel, call again from history', async ({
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
  await page.screenshot({ path: resolve(shots, 'phone-area.png') });

  const cdp = await chromium.connectOverCDP(
    process.env.TRIAL_DPHONE_CDP ?? 'http://127.0.0.1:9333',
  );
  const app = cdp.contexts()[0].pages()[0];
  const answer = app.getByRole('button', { name: /^Answer$/ }).first();
  const decline = app.getByRole('button', { name: /^Decline$/ }).first();
  const devHangup = app.getByRole('button', { name: /^Hang up$/ }).first();
  const status = page.locator('.phone-current-status');
  const field = page.getByRole('textbox', { name: either('workspace:phone.dial.number') });
  const stateIs = (state: string, timeout = 30_000) =>
    expect(status).toContainText(contains(`workspace:phone.state.${state}`), { timeout });

  /** dials what is on the pad and returns the call id */
  const dial = async () => {
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/phone/calls') && r.request().method() === 'POST',
    );
    const started = Date.now();
    await page.getByRole('button', { name: either('workspace:phone.dial.call') }).click();
    const body = (await (await response).json()) as { status: string; callId?: string };
    expect(body.status).toBe('dialing');
    await expect(answer).toBeVisible({ timeout: 30_000 });
    return { callId: body.callId!, ringMs: Date.now() - started };
  };
  /** back to the pad with this number, from the first history row */
  const callAgainFromHistory = async () => {
    const close = page.getByRole('button', { name: either('workspace:phone.close') });
    if (await close.isVisible()) await close.click();
    await page
      .getByRole('button', {
        name: either('workspace:phone.history.callAgainLabel', { number: CUSTOMER }),
      })
      .first()
      .click();
    await expect(field).toHaveValue(CUSTOMER);
  };
  const settle = async (callId: string, expected: RegExp) => {
    await expect.poll(() => row(callId), { timeout: 30_000 }).toMatch(expected);
    return row(callId);
  };

  // 1. talk, then hang up from Workspace (the server kills the legs)
  await field.fill(CUSTOMER);
  const first = await dial();
  note('1.ringMs', first.ringMs);
  await answer.click();
  await stateIs('active');
  await page.waitForTimeout(8_000);
  await page.screenshot({ path: resolve(shots, '1-active.png') });
  await app.screenshot({ path: resolve(shots, '1-dphone-active.png') });
  await page.getByRole('button', { name: either('workspace:phone.hangup') }).click();
  await stateIs('completed');
  await expect(devHangup).toBeHidden({ timeout: 15_000 });
  note('1.row', await settle(first.callId, /^ENDED\|USER\|/));
  note('1.customerHears', heard());
  await page.screenshot({ path: resolve(shots, '1-ended.png') });

  // 2. call again from history; the customer hangs up
  await callAgainFromHistory();
  const second = await dial();
  await answer.click();
  await stateIs('active');
  await page.waitForTimeout(5_000);
  note('2.customerHangsUp', customerHangsUp());
  await stateIs('completed');
  await expect(devHangup).toBeHidden({ timeout: 15_000 });
  note('2.row', await settle(second.callId, /^ENDED\|REMOTE\|/));

  // 3. hang up on the D-Phone
  await callAgainFromHistory();
  const third = await dial();
  await answer.click();
  await stateIs('active');
  await page.waitForTimeout(4_000);
  await devHangup.click();
  await stateIs('completed');
  note('3.row', await settle(third.callId, /^ENDED\|USER\|/));

  // 4. decline on the D-Phone: the number is never called
  await callAgainFromHistory();
  const fourth = await dial();
  await decline.click();
  await stateIs('cancelled');
  note('4.row', await settle(fourth.callId, /^ENDED\|USER\|/));

  // 5. hang up from Workspace while the D-Phone rings
  await callAgainFromHistory();
  const fifth = await dial();
  await page.getByRole('button', { name: either('workspace:phone.hangup') }).click();
  await stateIs('cancelled');
  await expect(answer).toBeHidden({ timeout: 15_000 });
  note('5.row', await settle(fifth.callId, /^ENDED\|USER\|/));

  await page.getByRole('button', { name: either('workspace:phone.close') }).click();
  await expect(page.getByRole('row').nth(1)).toContainText(
    contains('workspace:phone.state.cancelled'),
  );
  await page.screenshot({ path: resolve(shots, 'history.png'), fullPage: true });
  await cdp.close().catch(() => undefined);
});
