import { execFileSync } from 'node:child_process';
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

/**
 * #1248 real calls through a voice flow on UAT Solo. The Admin uploads prompts, publishes a flow (greeting → menu →
 * member number → queue) and binds it to a managed number; the sim carrier's customer phone 0810000004 then calls:
 *   silent = presses nothing, the flow asks twice, says goodbye and hangs up
 *   number = presses 1 and a member number, waits in the queue and hangs up
 *   agent  = presses 0 and agent1000 answers on the trial's D-Phone (VOICE_FLOW_TRIAL_STEPS without it needs no Agent)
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
  test.setTimeout(480_000);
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
  const flow = (await call('POST', '/api/v1/flows', {
    name: `Trial voice flow ${stamp}`,
    description: 'Solo trial (voice-flow-trial.spec.ts)',
    family: 'VOICE',
    document: {
      schemaVersion: 'FLOW_AUTHORING_V1',
      family: 'VOICE',
      variables: [{ key: 'memberNo', type: 'string', label: 'Member number', showToAgent: true }],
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
  await call('POST', `/api/v1/flows/${flow.id}/publish`, { note: 'trial' });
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

  const seen = new Set<string>();
  /** the run of this call, once `done` holds */
  const run = async (done: (run: Run) => boolean, timeout: number) => {
    let found: Run | undefined;
    await expect
      .poll(
        async () => {
          const { runs } = (await call('GET', `/api/v1/flows/${flow.id}/runs?days=1`)) as {
            runs: Run[];
          };
          found = runs.find((candidate) => !seen.has(candidate.id));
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
      phone('dial', DID);
      await run(at('menu'), 30_000);
      await keys('0');
      const popup = agent.getByRole('region', { name: th('workspace:incomingPopup.region') });
      await expect(popup).toBeVisible({ timeout: 40_000 });
      await agent.screenshot({ path: resolve(shots, '02-agent-ringing.png') });
      await popup
        .getByRole('button', { name: th('dphone:accept') })
        .first()
        .click();
      const hangup = agent.getByRole('button', { name: th('dphone:hangup') }).first();
      await expect(hangup).toBeVisible({ timeout: 20_000 });
      await agent.waitForTimeout(8_000);
      await agent.screenshot({ path: resolve(shots, '03-agent-active.png') });
      const { id } = await run(ended, 10_000);
      expect((await detail('agent', id)).outcome).toBe('QUEUED');
      await hangup.click();
      await agent.waitForTimeout(3_000);
      heard('agent');
      await agent.screenshot({ path: resolve(shots, '04-agent-wrapup.png') });
    }

    await admin.reload();
    await admin.waitForTimeout(3_000);
    await admin.screenshot({ path: resolve(shots, '05-designer-after.png') });
  } finally {
    phone('hangup');
    await bind(number!.flowId);
  }
});
