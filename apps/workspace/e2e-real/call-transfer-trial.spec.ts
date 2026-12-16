import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { th } from '../e2e/catalog';
import {
  adminSession,
  agentPassword,
  agentReady,
  signIn,
  workspaceOrigin,
} from './flow-trial-helpers';
import { outcome } from './wrapup-outcome';

/**
 * #1267 real transfers on UAT Solo. The customer phone 0810000004 of the sim carrier calls 021000011; agent1000 and
 * agent1001 answer on a D-Phone each (TRANSFER_TRIAL_DEVICES=<device of 1000>,<device of 1001>).
 *   chain   = 1000 answers and sends the call to "Trial Billing" with a note, 1001 answers, sees the note and sends it
 *             back, 1000 answers again and the customer hangs up: three works, three recordings
 *   leave   = the customer hangs up while waiting for the second Agent
 *   restart = Telephony restarts while the customer waits for the second Agent, who answers afterwards
 * Run with scripts/solo-transfer-trial.sh, not in CI. The queue stays in the tenant, switched off; skills are put back.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/transfer');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const steps = (process.env.TRANSFER_TRIAL_STEPS ?? 'chain,leave,restart').split(',');
const devices = need('TRANSFER_TRIAL_DEVICES').split(',');
const CUSTOMER = '0810000004';
const DID = '021000011';
const SECOND_QUEUE = 'Trial Billing';
const NOTE = 'Trial: charged twice for November';

const ssh = (target: string, command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', need(target), command], { encoding: 'utf8' });
function phone(command: string, params?: string) {
  const json = JSON.stringify({ command, ...(params ? { params } : {}), token: 't' });
  return ssh(
    'TRIAL_CARRIER_SSH',
    `printf '%s' '${json.length}:${json},' | timeout 1 nc 127.0.0.1 4504 || true`,
  );
}
function heard(name: string) {
  writeFileSync(
    resolve(shots, `${name}-customer-heard.wav`),
    execFileSync(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        need('TRIAL_CARRIER_SSH'),
        `sudo -n cat /var/lib/baresip-sim/${CUSTOMER}/last-call.wav`,
      ],
      { maxBuffer: 256 * 1024 * 1024 },
    ),
  );
}

interface Work {
  id: string;
  segment: number;
  state: string;
  reason: string | null;
  agent: string | null;
  queue: string;
  files: { status: string; sec: number | null }[];
}

test('an Agent sends a real call to another queue', async ({ browser, page: first }) => {
  test.setTimeout(900_000);
  mkdirSync(shots, { recursive: true });
  const note = (key: string, value: unknown) =>
    console.log(`[trial] ${key}: ${JSON.stringify(value)}`);
  const { admin, call, tenantId } = await adminSession(browser);
  const started = new Date(Date.now() - 2_000).toISOString();

  /** every work of the calls since `since`, oldest first */
  const works = (since: string): Work[] =>
    JSON.parse(
      ssh(
        'TRIAL_CARRIER_SSH',
        `cd /tmp && sudo -n -u postgres psql -d dcontact -Atc "select coalesce(json_agg(w order by w.created,w.segment),'[]') from (
          select i.id,c.segment,i.state,c.terminal_reason reason,u.display_name agent,q.name queue,i.created_at created,
            (select coalesce(json_agg(json_build_object('status',r.status,'sec',r.duration_sec)),'[]') from recordings r
              where r.tenant_id=i.tenant_id and r.interaction_id=i.id) files
          from voice_managed_calls c join interactions i on i.id=c.interaction_id and i.tenant_id=c.tenant_id
          join queues q on q.id=i.queue_id left join users u on u.id=i.agent_id
          where c.tenant_id='${tenantId}' and i.created_at at time zone 'UTC'>='${since}') w"`,
      ),
    ) as Work[];
  const until = async (
    since: string,
    what: string,
    done: (list: Work[]) => boolean,
    ms = 30_000,
  ) => {
    let list: Work[] = [];
    await expect
      .poll(
        () => {
          list = works(since);
          return done(list);
        },
        { timeout: ms, intervals: [1_000], message: what },
      )
      .toBe(true);
    note(what, list);
    return list;
  };

  // ── the second queue and the skill both Agents need ──
  type Queue = { id: string; name: string; teamId: string; configRevision: number };
  const queues = async () =>
    ((await call('GET', '/api/v1/tenant-voice/queues?limit=100')) as { items: Queue[] }).items;
  const reason = { reasonCode: 'ADMIN_CONFIGURATION', reason: 'Solo transfer trial' };
  const managed = (await queues()).find((queue) => queue.name === 'Managed Line')!;
  expect(managed, 'the queue behind the number').toBeTruthy();
  const required = (
    (await call('GET', `/api/v1/tenant-voice/queues/${managed.id}/required-skills`)) as {
      items: { skillId: string; minLevel?: number }[];
    }
  ).items.map(({ skillId, minLevel }) => ({ skillId, minLevel: minLevel ?? 1 }));
  if (!(await queues()).some((queue) => queue.name === SECOND_QUEUE))
    await call('POST', '/api/v1/tenant-voice/queues', {
      commandId: randomUUID(),
      name: SECOND_QUEUE,
      teamId: managed.teamId,
    });
  const second = (await queues()).find((queue) => queue.name === SECOND_QUEUE)!;
  // refused with CONFIG_BUSY while the router holds its lock or an Agent still has work
  const settled = (change: () => Promise<unknown>) =>
    expect(change).toPass({ timeout: 90_000, intervals: [2_000] });
  const path = `/api/v1/tenant-voice/queues/${second.id}`;
  const revision = async (of: string) =>
    ((await call('GET', of)) as { configRevision: number }).configRevision;
  await settled(async () => {
    const current = (await call('GET', `${path}/required-skills`)) as {
      configRevision: number;
      items: unknown[];
    };
    if (!current.items.length)
      await call('PUT', `${path}/required-skills`, {
        ...reason,
        commandId: randomUUID(),
        expectedRevision: current.configRevision,
        items: required,
      });
  });
  const switchQueue = (isActive: boolean) =>
    settled(async () =>
      call('PATCH', path, {
        ...reason,
        commandId: randomUUID(),
        expectedRevision: await revision(path),
        isActive,
        ...(isActive ? { recordingEnabled: true } : {}),
      }),
    );
  const roster = (
    (await call('GET', '/api/v1/tenant-voice/people/roster?limit=100')) as {
      items: { id: string; displayName: string }[];
    }
  ).items;
  type Skills = { configRevision: number; items: { skillId: string; level: number }[] };
  const skillPath = (name: string) =>
    `/api/v1/tenant-voice/people/users/${roster.find((user) => user.displayName === name)!.id}/skills`;
  const editable = (
    (await call('GET', '/api/v1/tenant-voice/skills?limit=100')) as {
      items: { id: string; legacy: boolean }[];
    }
  ).items.filter((skill) => !skill.legacy);
  const setSkills = async (name: string, items?: Skills['items']) => {
    let before: Skills['items'] = [];
    await settled(async () => {
      const current = (await call('GET', skillPath(name))) as Skills;
      before = current.items
        .filter((item) => editable.some((skill) => skill.id === item.skillId))
        .map(({ skillId, level }) => ({ skillId, level }));
      const kept = before.filter((item) => !required.some((r) => r.skillId === item.skillId));
      await call('PUT', skillPath(name), {
        ...reason,
        commandId: randomUUID(),
        expectedRevision: current.configRevision,
        items: items ?? [
          ...kept,
          ...required.map(({ skillId, minLevel }) => ({ skillId, level: minLevel })),
        ],
      });
    });
    return before;
  };

  const context = await browser.newContext({
    locale: 'th-TH',
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
    permissions: ['microphone'],
  });
  const other = await context.newPage();
  for (const page of [first, other]) page.setDefaultTimeout(20_000);

  const ready = async (page: Page, index: 0 | 1) => {
    process.env.WEBCHAT_TRIAL_DEVICE = devices[index];
    await page.reload();
    expect(await agentReady(page), `the D-Phone of agent100${index} is online`).toBe(true);
  };
  const enter = async (page: Page, index: 0 | 1) => {
    await signIn(
      page,
      `${workspaceOrigin}/?tenant=demo`,
      `agent100${index}@demo.local`,
      agentPassword,
      th('dphone:embedAuth.signIn'),
    );
    await ready(page, index);
    if (await wrapUp(page, 'Transfer trial: left by a failed run', 6_000).catch(() => false))
      await ready(page, index);
  };
  async function wrapUp(page: Page, words: string, timeout = 20_000) {
    await page
      .getByRole('tab', { name: th('workspace:layout.inspector.tabs.wrapup'), exact: true })
      .click({ timeout: 4_000 })
      .catch(() => undefined);
    const assisted = outcome(page, 'assisted');
    await assisted.waitFor({ timeout });
    await assisted.click();
    await page.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill(words);
    await page.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    await expect(page.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
    return true;
  }
  const answer = async (page: Page, name: string) => {
    const popup = page.getByRole('region', { name: th('workspace:incomingPopup.region') });
    await expect(popup, `${name} rings`).toBeVisible({ timeout: 45_000 });
    await page.screenshot({ path: resolve(shots, `${name}-ringing.png`) });
    // the popup ignores a click right after it appears
    await page.waitForTimeout(1_500);
    await popup
      .getByRole('button', { name: th('dphone:accept') })
      .first()
      .click();
    await expect(transferButton(page), `${name} talks`).toBeEnabled({ timeout: 30_000 });
  };
  const transferButton = (page: Page) =>
    page.locator('.aw-transfer-action').getByRole('button').first();
  const transfer = async (page: Page, queue: string, name: string, words?: string) => {
    await transferButton(page).click();
    const panel = page.locator('.aw-transfer');
    await panel.getByRole('radio', { name: new RegExp(queue) }).click();
    if (words) await panel.getByRole('textbox').last().fill(words);
    await page.screenshot({ path: resolve(shots, `${name}-panel.png`) });
    await panel.getByRole('button', { name: th('workspace:transfer.send', { queue }) }).click();
    await expect(
      page.getByText(th('workspace:transfer.done', { queue })),
      'the Agent is told it is done',
    ).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: resolve(shots, `${name}-done.png`) });
  };

  const before: Record<string, Skills['items']> = {};
  try {
    await switchQueue(true);
    for (const name of ['Agent 1000', 'Agent 1001']) before[name] = await setSkills(name);
    note('skillsBefore', before);
    await enter(first, 0);

    if (steps.includes('chain')) {
      const since = new Date().toISOString();
      phone('dial', DID);
      await answer(first, 'chain-1');
      // only now, so that the first call could only reach agent1000
      await enter(other, 1);
      await first.waitForTimeout(6_000);
      await transfer(first, SECOND_QUEUE, 'chain-1', NOTE);
      await answer(other, 'chain-2');
      await expect(other.getByText(NOTE)).toBeVisible();
      await other.screenshot({ path: resolve(shots, 'chain-2-note.png') });
      await wrapUp(first, 'Transfer trial 1');
      await ready(first, 0);
      await other.waitForTimeout(6_000);
      await transfer(other, 'Managed Line', 'chain-2');
      await answer(first, 'chain-3');
      await first.waitForTimeout(6_000);
      phone('hangup');
      const list = await until(
        since,
        'chain',
        (all) =>
          all.length === 3 &&
          all.every((work) => work.files.length === 1 && work.files[0]!.sec !== null) &&
          all[2]!.state === 'WRAPUP',
        60_000,
      );
      expect(list.map((work) => [work.segment, work.agent, work.queue, work.reason])).toEqual([
        [1, 'Agent 1000', 'Managed Line', 'TRANSFERRED'],
        [2, 'Agent 1001', SECOND_QUEUE, 'TRANSFERRED'],
        [3, 'Agent 1000', 'Managed Line', 'CALLER_HANGUP'],
      ]);
      heard('chain');
      await wrapUp(other, 'Transfer trial 2');
      await wrapUp(first, 'Transfer trial 3');
      await ready(first, 0);
      await other.close();
    }

    for (const step of ['leave', 'restart'].filter((name) => steps.includes(name))) {
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      // nobody but agent1000 takes the first call
      await page.goto(`${workspaceOrigin}/?tenant=demo`);
      const since = new Date().toISOString();
      phone('dial', DID);
      await answer(first, `${step}-1`);
      await ready(page, 1);
      await transfer(first, SECOND_QUEUE, `${step}-1`);
      if (step === 'leave') {
        await page.waitForTimeout(3_000);
        phone('hangup');
        const list = await until(
          since,
          'leave',
          (all) => all.length === 2 && !['QUEUED', 'ASSIGNED', 'ACTIVE'].includes(all[1]!.state),
        );
        expect(list[1]!.state).toBe('ABANDONED');
      } else {
        ssh('TRIAL_APP_SSH', 'docker restart dcontact-solo-telephony-1');
        await answer(page, 'restart-2');
        await page.waitForTimeout(5_000);
        phone('hangup');
        await until(since, 'restart', (all) => all.length === 2 && all[1]!.state === 'WRAPUP');
        heard('restart');
        await wrapUp(page, 'Transfer trial restart 2');
      }
      await wrapUp(first, `Transfer trial ${step}`);
      await ready(first, 0);
      await page.close();
    }
  } catch (error) {
    // the clean-up below may fail too and would hide this one
    console.log(`[trial] failed: ${String(error).slice(0, 900)}`);
    await first.screenshot({ path: resolve(shots, 'failed-1.png') }).catch(() => undefined);
    await other.screenshot({ path: resolve(shots, 'failed-2.png') }).catch(() => undefined);
    note('works', works(started));
    throw error;
  } finally {
    phone('hangup');
    await first.waitForTimeout(3_000);
    for (const page of [first, ...context.pages()])
      await wrapUp(page, 'Transfer trial: clean-up', 5_000).catch(() => undefined);
    // a long run outlives the Admin's token: the page gets a new one
    await admin.reload();
    await admin.waitForTimeout(4_000);
    for (const [name, items] of Object.entries(before)) await setSkills(name, items);
    await switchQueue(false);
  }
});
