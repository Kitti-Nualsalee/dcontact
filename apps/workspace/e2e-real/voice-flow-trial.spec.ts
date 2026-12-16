import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { th } from '../e2e/catalog';
import {
  adminSession,
  agentPassword,
  agentReady,
  consoleOrigin,
  signIn,
  workspaceOrigin,
  type Entry,
} from './flow-trial-helpers';
import { outcome } from './wrapup-outcome';

/**
 * #1248 real calls through a voice flow on UAT Solo. The Admin uploads prompts, publishes a flow (greeting → menu →
 * member number → queue) and binds it to a managed number; the sim carrier's customer phone 0810000004 then calls:
 *   silent = presses nothing, the flow asks twice, says goodbye and hangs up
 *   number = presses 1 and a member number, waits in the queue and hangs up
 *   agent  = presses 1 and a member number and agent1000 answers on the trial's D-Phone (VOICE_FLOW_TRIAL_STEPS without it needs no Agent)
 *   restart = Telephony restarts while the menu waits and again while the caller waits in the queue
 *   away   = the caller hangs up while Telephony is down; the work must not stay in the queue
 *   many   = six calls at once, each must keep its own digits
 *   sensitive = the number is marked sensitive and must not come back from the API
 * Run with scripts/solo-voice-flow-trial.sh, not in CI. The number is bound back afterwards; the flow and the prompts
 * stay in the tenant ("Trial voice flow <stamp>", "Trial …").
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/voice-flow');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const steps = (process.env.VOICE_FLOW_TRIAL_STEPS ?? 'silent,number,agent').split(',');
const CUSTOMER = '0810000004';
const DID = '021000011';

const ssh = (command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', need('TRIAL_CARRIER_SSH'), command], {
    encoding: 'utf8',
  });
/** a command for the customer's phone (baresip ctrl_tcp) */
function phone(command: string, params?: string) {
  const json = JSON.stringify({ command, ...(params ? { params } : {}), token: 't' });
  return ssh(`printf '%s' '${json.length}:${json},' | timeout 1 nc 127.0.0.1 4504 || true`);
}
/** what the customer heard: the recording of the last call */
function heard(name: string) {
  const wav = execFileSync(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      need('TRIAL_CARRIER_SSH'),
      `sudo -n cat /var/lib/baresip-sim/${CUSTOMER}/last-call.wav`,
    ],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  writeFileSync(resolve(shots, `${name}-customer-heard.wav`), wav);
}

interface Run {
  id: string;
  status: string;
  outcome: string | null;
  nodeId: string | null;
  startedAt: string;
  trace?: { nodeId: string; port?: string; value?: unknown; type: string }[];
}

test('voice flow: prompts, menu, digits and queue on real calls', async ({
  browser,
  page: agent,
}) => {
  test.setTimeout(600_000);
  agent.setDefaultTimeout(20_000);
  mkdirSync(shots, { recursive: true });
  const stamp = Date.now().toString(36);
  const note = (key: string, value: unknown) =>
    console.log(`[trial] ${key}: ${JSON.stringify(value)}`);
  const { admin, call } = await adminSession(browser);
  const options = (await call('GET', '/api/v1/flows/options')) as {
    queues: { id: string; name: string; voice: boolean }[];
    entries: Entry[];
  };
  const numbers = options.entries.filter((entry) => entry.kind === 'VOICE_DESTINATION');
  note('numbers', numbers);
  note(
    'voiceQueues',
    options.queues.filter((queue) => queue.voice).map((queue) => queue.name),
  );
  const number = numbers.find(
    (entry) => entry.name === (process.env.VOICE_FLOW_TRIAL_NUMBER ?? '2002'),
  );
  const queue = options.queues.find((candidate) => candidate.voice);
  expect(number, 'the managed number').toBeTruthy();
  expect(queue, 'a queue that takes calls').toBeTruthy();

  // ── prompts: WAV files made by the script ──
  const listed = (await call('GET', '/api/v1/voice-prompts')) as {
    prompts: { id: string; name: string }[];
  };
  const prompt = async (file: string) => {
    const name = `Trial ${file}`;
    const existing = listed.prompts.find((candidate) => candidate.name === name);
    if (existing) return existing.id;
    const wav = readFileSync(resolve(need('VOICE_FLOW_TRIAL_PROMPTS'), `${file}.wav`));
    const path = `/api/v1/voice-prompts?${new URLSearchParams({ name, language: 'th' })}`;
    return ((await call('POST', path, wav)) as { id: string }).id;
  };
  const clips = {
    greeting: await prompt('greeting'),
    menu: await prompt('menu'),
    member: await prompt('member number'),
    goodbye: await prompt('goodbye'),
  };
  const audio = (id: string) => ({ th: [id] });
  const edge = (from: string, portId: string, to: string) => ({
    edgeId: `${from}-${portId}`,
    source: { nodeId: from, portId },
    target: { nodeId: to },
  });
  const publish = async (name: string, variable: Record<string, unknown>) => {
    const created = (await call('POST', '/api/v1/flows', {
      name: `${name} ${stamp}`,
      description: 'Solo trial (voice-flow-trial.spec.ts)',
      family: 'VOICE',
      document: {
        schemaVersion: 'FLOW_AUTHORING_V1',
        family: 'VOICE',
        variables: [{ key: 'memberNo', type: 'string', label: 'Member number', ...variable }],
        trigger: { nodeId: 'start', type: 'TRIGGER' },
        nodes: [
          { nodeId: 'greet', type: 'PLAY', config: { audio: audio(clips.greeting) } },
          {
            nodeId: 'menu',
            type: 'COLLECT',
            config: {
              mode: 'MENU',
              audio: audio(clips.menu),
              options: [
                { portId: 'member', key: '1', label: 'Members' },
                { portId: 'agent', key: '0', label: 'Agent' },
              ],
              timeoutSec: 4,
              maxAttempts: 2,
            },
          },
          {
            nodeId: 'number',
            type: 'COLLECT',
            config: {
              mode: 'DIGITS',
              audio: audio(clips.member),
              assign: 'memberNo',
              minDigits: 4,
              maxDigits: 6,
              terminator: '#',
              interDigitSec: 4,
              timeoutSec: 6,
              maxAttempts: 2,
            },
          },
          {
            nodeId: 'toQueue',
            type: 'QUEUE',
            config: {
              queue: { value: queue!.id },
              waiting: { maxWaitSec: 60, audio: audio(clips.greeting) },
            },
          },
          { nodeId: 'bye', type: 'END', config: { audio: audio(clips.goodbye) } },
        ],
        edges: [
          edge('start', 'next', 'greet'),
          edge('greet', 'next', 'menu'),
          edge('menu', 'member', 'number'),
          edge('menu', 'agent', 'toQueue'),
          edge('menu', 'noMatch', 'bye'),
          edge('menu', 'timeout', 'bye'),
          edge('number', 'done', 'toQueue'),
          edge('number', 'noMatch', 'bye'),
          edge('number', 'timeout', 'bye'),
          edge('toQueue', 'failed', 'bye'),
        ],
        settings: { fallbackNodeId: 'toQueue' },
      },
    })) as { id: string };
    await call('POST', `/api/v1/flows/${created.id}/publish`, { note: 'trial' });
    return created;
  };
  let flow = await publish('Trial voice flow', { showToAgent: true });
  const bind = async (flowId: string | null) => {
    const current = (
      (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] }
    ).entries.find((entry) => entry.id === number!.id)!;
    if (current.flowId === flowId) return;
    await call('PUT', `/api/v1/flows/entries/VOICE_DESTINATION/${number!.id}`, {
      expectedRevision: current.revision,
      flowId,
    });
  };

  // the Agent of the trial needs the skill of the queue: added for the call, put back afterwards
  type Skills = { configRevision: number; items: { skillId: string; level: number }[] };
  const agentSkills = async (items: Skills['items']) => {
    const { items: roster } = (await call(
      'GET',
      '/api/v1/tenant-voice/people/roster?limit=100',
    )) as { items: { id: string; displayName: string }[] };
    const path = `/api/v1/tenant-voice/people/users/${roster.find((user) => user.displayName === 'Agent 1000')!.id}/skills`;
    const current = (await call('GET', path)) as Skills;
    // skills of legacy queues are listed too, but this API neither takes nor removes them
    const { items: editable } = (await call('GET', '/api/v1/tenant-voice/skills?limit=100')) as {
      items: { id: string; legacy: boolean }[];
    };
    const kept = current.items.filter((item) =>
      editable.some(({ id, legacy }) => !legacy && id === item.skillId),
    );
    await call('PUT', path, {
      commandId: randomUUID(),
      expectedRevision: current.configRevision,
      reasonCode: 'ADMIN_CONFIGURATION',
      reason: 'Solo voice flow trial',
      items,
    });
    return kept.map(({ skillId, level }) => ({ skillId, level }));
  };
  // refused with CONFIG_BUSY while the router holds its lock or the Agent still has work
  const lendSkills = async (items: Skills['items']) => {
    let before: Skills['items'] = [];
    await expect(async () => {
      before = await agentSkills(items);
    }).toPass({ timeout: 60_000, intervals: [2_000] });
    return before;
  };
  let restoreSkills: Skills['items'] | undefined;
  let wrapped = false;
  const wrapUp = async (text: string) => {
    await agent
      .getByRole('tab', { name: th('workspace:layout.inspector.tabs.wrapup'), exact: true })
      .click({ timeout: 4_000 })
      .catch(() => undefined);
    const assisted = outcome(agent, 'assisted');
    await assisted.waitFor({ timeout: 6_000 });
    await assisted.click();
    await agent.getByRole('textbox', { name: th('workspace:wrapup.note') }).fill(text);
    await agent.getByRole('button', { name: th('workspace:wrapup.submit') }).click();
    await expect(agent.getByRole('heading', { name: th('workspace:wrapup.saved') })).toBeVisible();
    // the API refuses a change of the Agent's skills while they still have work
    await agent.waitForTimeout(2_000);
  };

  const seen = new Set<string>();
  /** the run of this call, once `done` holds */
  const run = async (done: (run: Run) => boolean, timeout: number) => {
    let found: Run | undefined;
    await expect
      .poll(
        async () => {
          const { items } = (await call('GET', `/api/v1/flows/${flow.id}/runs?days=1`)) as {
            items: Run[];
          };
          found = items.find((candidate) => !seen.has(candidate.id));
          return Boolean(found && done(found));
        },
        { timeout, intervals: [500] },
      )
      .toBe(true);
    return found!;
  };
  const detail = async (name: string, id: string) => {
    seen.add(id);
    const full = (await call('GET', `/api/v1/flows/${flow.id}/runs/${id}`)) as Run;
    note(`${name}.trace`, full.trace);
    return full;
  };
  const at = (nodeId: string) => (candidate: Run) => candidate.nodeId === nodeId;
  const ended = (candidate: Run) => candidate.outcome !== null;
  const keys = async (value: string) => {
    for (const key of value) {
      phone('sndcode', key);
      await admin.waitForTimeout(300);
    }
  };

  try {
    if (steps.includes('restore')) {
      const lent = (
        (await call('GET', `/api/v1/tenant-voice/queues/${queue!.id}/required-skills`)) as {
          items: { skillId: string }[];
        }
      ).items.map((item) => item.skillId);
      const before = await lendSkills([]);
      restoreSkills = before.filter((item) => !lent.includes(item.skillId));
      return;
    }
    await bind(flow.id);
    await admin.goto(`${consoleOrigin}/?tenant=demo&view=flows&flow=${flow.id}`);
    await admin.waitForTimeout(3_000);
    await admin.screenshot({ path: resolve(shots, '01-designer.png') });

    if (steps.includes('silent')) {
      phone('dial', DID);
      const { id } = await run(ended, 90_000);
      const full = await detail('silent', id);
      expect(full.outcome).toBe('ENDED');
      expect(full.trace!.some((entry) => entry.nodeId === 'menu' && entry.port === 'timeout')).toBe(
        true,
      );
      await admin.waitForTimeout(2_000);
      heard('silent');
    }

    if (steps.includes('number')) {
      phone('dial', DID);
      await run(at('menu'), 30_000);
      await keys('1');
      await run(at('number'), 15_000);
      await keys('1234#');
      const { id } = await run(ended, 30_000);
      const full = await detail('number', id);
      expect(full.outcome).toBe('QUEUED');
      // the waiting audio plays for a while before the customer gives up
      await admin.waitForTimeout(8_000);
      phone('hangup');
      await admin.waitForTimeout(2_000);
      heard('number');
    }

    if (steps.includes('agent')) {
      await signIn(
        agent,
        `${workspaceOrigin}/?tenant=demo`,
        'agent1000@demo.local',
        agentPassword,
        th('dphone:embedAuth.signIn'),
      );
      expect(await agentReady(agent), 'a D-Phone of agent1000 is online').toBe(true);
      // work a failed run left behind
      const left = await wrapUp('Voice flow trial: left by a failed run').then(
        () => true,
        () => false,
      );
      // finishing old work leaves the Agent Offline: sign in again through the gate
      if (left) {
        await agent.reload();
        expect(await agentReady(agent), 'the Agent is ready again').toBe(true);
      }
      const required = (await call(
        'GET',
        `/api/v1/tenant-voice/queues/${queue!.id}/required-skills`,
      )) as { items: { skillId: string; level?: number; minLevel?: number }[] };
      note('requiredSkills', required.items);
      restoreSkills = await lendSkills(
        required.items.map((item) => ({
          skillId: item.skillId,
          level: item.level ?? item.minLevel ?? 1,
        })),
      );
      note('agentSkillsBefore', restoreSkills);
      const direct = steps.includes('direct');
      if (direct) await bind(null);
      phone('dial', DID);
      if (!direct) {
        await run(at('menu'), 30_000);
        await keys('1');
        await run(at('number'), 15_000);
        await keys('5678#');
      }
      const popup = agent.getByRole('region', { name: th('workspace:incomingPopup.region') });
      await expect(popup).toBeVisible({ timeout: 40_000 });
      await agent.screenshot({ path: resolve(shots, '02-agent-ringing.png') });
      // the popup ignores a click right after it appears
      await agent.waitForTimeout(1_500);
      await popup
        .getByRole('button', { name: th('dphone:accept') })
        .first()
        .click();
      await agent.waitForTimeout(4_000);
      await agent.screenshot({ path: resolve(shots, '03-agent-active.png') });
      await agent
        .getByRole('tab', { name: th('workspace:layout.inspector.tabs.readiness'), exact: true })
        .click();
      const hangup = agent.getByRole('button', { name: th('dphone:hangup') }).first();
      // there before the answer too, but only works during the call
      await expect(hangup).toBeEnabled({ timeout: 20_000 });
      await agent.waitForTimeout(8_000);
      if (!direct)
        await expect(
          agent.getByRole('region', { name: th('workspace:chat.flow.title') }),
        ).toContainText('5678');
      await agent.screenshot({ path: resolve(shots, '03-agent-active.png') });
      const { id } = await run(ended, 10_000);
      expect((await detail('agent', id)).outcome).toBe('QUEUED');
      await hangup.click();
      await agent.waitForTimeout(3_000);
      heard('agent');
      await agent.screenshot({ path: resolve(shots, '04-agent-wrapup.png') });
      await wrapUp('Voice flow trial');
      wrapped = true;
    }

    if (steps.includes('restart')) {
      // Telephony goes away twice: while the menu waits for a key, and while the caller waits in the queue
      const restart = () => {
        const started = Date.now();
        execFileSync('ssh', [
          '-o',
          'BatchMode=yes',
          need('TRIAL_APP_SSH'),
          'docker restart dcontact-solo-telephony-1',
        ]);
        note('restart.ms', Date.now() - started);
      };
      phone('dial', DID);
      const { id } = await run(at('menu'), 30_000);
      restart();
      await expect(async () => {
        phone('sndcode', '1');
        await run(at('number'), 2_000);
      }).toPass({ timeout: 60_000, intervals: [500] });
      await admin.waitForTimeout(1_000);
      await keys('2468#');
      await run(ended, 30_000);
      restart();
      // the waiting sound has to come back for a caller who is still there
      await admin.waitForTimeout(20_000);
      const full = await detail('restart', id);
      expect(full.outcome).toBe('QUEUED');
      phone('hangup');
      await admin.waitForTimeout(2_000);
      heard('restart');
    }

    if (steps.includes('away')) {
      // the caller hangs up while Telephony is down: nobody tells it, so it has to find out by itself
      const telephony = (verb: 'stop' | 'start') =>
        execFileSync('ssh', [
          '-o',
          'BatchMode=yes',
          need('TRIAL_APP_SSH'),
          `docker ${verb} dcontact-solo-telephony-1`,
        ]);
      phone('dial', DID);
      await run(at('menu'), 30_000);
      await keys('1');
      await run(at('number'), 15_000);
      await keys('1357#');
      const { id } = await run(ended, 30_000);
      const state = () =>
        ssh(
          `cd /tmp && sudo -n -u postgres psql -d dcontact -Atc "select i.state from flow_runs r join interactions i on i.id=r.interaction_id where r.id='${id}'"`,
        ).trim();
      expect(state()).toBe('QUEUED');
      telephony('stop');
      try {
        phone('hangup');
        await admin.waitForTimeout(3_000);
      } finally {
        telephony('start');
      }
      const started = Date.now();
      // well before the limit of the queue wait, which would end the call anyway
      await expect.poll(state, { timeout: 30_000, intervals: [1_000] }).toBe('ABANDONED');
      note('away.closedAfterMs', Date.now() - started);
    }

    if (steps.includes('many')) {
      // the carrier itself calls six times at once, each caller with their own number; `w` waits half a second
      const numbers = Array.from({ length: 6 }, (_, index) => `31415${index}`);
      ssh(
        numbers
          .map(
            (value) =>
              `sudo -n asterisk -rx 'channel originate PJSIP/${DID}@dcontact application SendDTMF ${'w'.repeat(10)}1${'w'.repeat(6)}${value}#${'w'.repeat(30)}'`,
          )
          .join('; '),
      );
      const runs = async () =>
        (
          (await call('GET', `/api/v1/flows/${flow.id}/runs?days=1`)) as { items: Run[] }
        ).items.filter((candidate) => !seen.has(candidate.id));
      await expect
        .poll(async () => (await runs()).filter(ended).length, { timeout: 60_000 })
        .toBe(numbers.length);
      const entered: unknown[] = [];
      for (const { id } of await runs()) {
        const full = await detail('many', id);
        expect(full.outcome).toBe('QUEUED');
        entered.push(full.trace!.find((entry) => entry.port === 'done')?.value);
      }
      expect(entered.sort()).toEqual(numbers);
      await admin.waitForTimeout(16_000);
    }

    if (steps.includes('sensitive')) {
      flow = await publish('Trial voice flow (sensitive)', { sensitive: true });
      await bind(flow.id);
      phone('dial', DID);
      await run(at('menu'), 30_000);
      await keys('1');
      await run(at('number'), 15_000);
      await keys('917355#');
      const { id } = await run(ended, 30_000);
      const full = await detail('sensitive', id);
      expect(full.outcome).toBe('QUEUED');
      expect(JSON.stringify(full)).not.toContain('917355');
      phone('hangup');
    }

    await admin.reload();
    await admin.waitForTimeout(3_000);
    await admin.screenshot({ path: resolve(shots, '05-designer-after.png') });
  } catch (error) {
    // the clean-up below may fail too and would hide this one
    console.log(`[trial] failed: ${String(error).slice(0, 600)}`);
    throw error;
  } finally {
    phone('hangup');
    if (restoreSkills && steps.includes('agent') && !wrapped) {
      await agent.waitForTimeout(3_000);
      await wrapUp('Voice flow trial: failed').catch(() => undefined);
    }
    // a long run outlives the Admin's token: the page gets a new one
    await admin.reload();
    await admin.waitForTimeout(4_000);
    await bind(null);
    if (restoreSkills) {
      const lent = restoreSkills;
      await lendSkills(lent);
    }
  }
});
