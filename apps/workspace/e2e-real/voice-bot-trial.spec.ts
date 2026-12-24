import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { adminSession, consoleOrigin, type Call, type Entry } from './flow-trial-helpers';

/**
 * #1365 5d a voice flow hands real calls to voice bots over SIP on UAT Solo. The sim carrier's customer phone 0810000004
 * calls 021000011; the menu key picks what happens:
 *   resolved = 1: bot 021000099 answers and talks, the sample bot sends `resolved` → goodbye
 *   handoff  = 2: same bot, the sample bot sends `handoff` → the call goes to the queue
 *   hangup   = 3: bot 021000098 says hello and hangs up without a report → Bot unavailable exit
 *   noanswer = 4: bot 021000097 rings and never answers → Bot unavailable exit after the pick-up time
 *   left     = 5: bot 021000099 talks; the customer hangs up and the bot's call must end too
 * The bots' numbers live in the sim carrier (infra/solo/sim-carrier/extensions.conf); the data and the result go
 * through the sample bot (scripts/sample-participant-bot.mjs, profile `sample-bot`) on the endpoint BOT_TRIAL_ENDPOINT.
 * Checks what reaches the bot: the call carries X-DContact-Session and the tenant's number, the start request only the
 * inputs the step sends (never the caller's number).
 * Run with scripts/solo-voice-bot-trial.sh, not in CI. Leaves bots "Trial voice bot …" and a flow "Trial voice bot
 * <stamp>" in the tenant; the number is bound back to no flow afterwards.
 */
const here = dirname(fileURLToPath(import.meta.url));
const shots = resolve(here, '../test-results-real/voice-bot');
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};
const steps = (process.env.VOICE_BOT_TRIAL_STEPS ?? 'resolved,handoff,hangup,noanswer,left').split(
  ',',
);
const CUSTOMER = '0810000004';
const DID = '021000011';
const endpointName = process.env.BOT_TRIAL_ENDPOINT ?? 'Sample services';

const sshTo = (target: string, command: string) =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', target, command], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
const carrier = (command: string) => sshTo(need('TRIAL_CARRIER_SSH'), command);
function phone(command: string, params?: string) {
  const json = JSON.stringify({ command, ...(params ? { params } : {}), token: 't' });
  return carrier(`printf '%s' '${json.length}:${json},' | timeout 1 nc 127.0.0.1 4504 || true`);
}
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
/** what the sim carrier logged about the bots' calls */
const botCalls = () =>
  carrier(`sudo -n grep -a 'voice-bot ' /var/log/asterisk/messages.log | tail -n 400 || true`)
    .split('\n')
    .filter(Boolean);
/** calls still up in the bots' dialplan (other calls on the carrier do not count) */
const botChannels = () =>
  carrier(`sudo -n asterisk -rx 'core show channels concise'`)
    .split('\n')
    .filter((line) => line.includes('!voice-bots!')).length;
/** the sample bot's `voice_start` lines */
const botStarts = () =>
  sshTo(
    need('TRIAL_APP_SSH'),
    `docker logs --since 30m dcontact-solo-sample-bot-1 2>&1 | grep voice_start | tail -n 20 || true`,
  )
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          sessionId: string;
          scenario: string;
          inputs: string[];
          fields: string[];
          replyUrl: boolean;
        },
    );

interface Automation {
  connections: { id: string; name: string; enabled: boolean; revision: number }[];
  participants: { id: string; name: string; kind: string; enabled: boolean; revision: number }[];
}
interface Run {
  id: string;
  status: string;
  outcome: string | null;
  nodeId: string | null;
  trace?: { nodeId: string; port?: string; value?: unknown; type: string }[];
}

async function voiceBots(call: Call) {
  const list = (await call('GET', '/api/v1/flow-automation')) as Automation;
  const endpoint = list.connections.find((c) => c.name === endpointName);
  expect(endpoint, `endpoint ${endpointName}`).toBeTruthy();
  if (!endpoint!.enabled)
    await call('PATCH', `/api/v1/flow-automation/connections/${endpoint!.id}`, {
      enabled: true,
      expectedRevision: endpoint!.revision,
    });
  const ensure = async (name: string, dialNumber: string) => {
    const body = {
      kind: 'VOICE_SIP',
      connectionId: endpoint!.id,
      dialNumber,
      monthlySessionLimit: 1000,
    };
    const found = list.participants.find((p) => p.name === name);
    if (!found)
      return (
        (await call('POST', '/api/v1/flow-automation/participants', { name, ...body })) as {
          participant: { id: string };
        }
      ).participant.id;
    await call('PATCH', `/api/v1/flow-automation/participants/${found.id}`, {
      ...body,
      kind: undefined,
      enabled: true,
      expectedRevision: found.revision,
    });
    return found.id;
  };
  return {
    talks: await ensure('Trial voice bot talks', '021000099'),
    hangsUp: await ensure('Trial voice bot hangs up', '021000098'),
    noAnswer: await ensure('Trial voice bot no answer', '021000097'),
  };
}

test('voice bots over SIP on real calls', async ({ browser }) => {
  test.setTimeout(600_000);
  mkdirSync(shots, { recursive: true });
  const stamp = Date.now().toString(36);
  const note = (key: string, value: unknown) =>
    console.log(`[trial] ${key}: ${JSON.stringify(value)}`);
  const { admin, call } = await adminSession(browser);
  const options = (await call('GET', '/api/v1/flows/options')) as {
    queues: { id: string; name: string; voice: boolean }[];
    entries: Entry[];
  };
  const number = options.entries.find(
    (entry) =>
      entry.kind === 'VOICE_DESTINATION' &&
      entry.name === (process.env.VOICE_FLOW_TRIAL_NUMBER ?? '2002'),
  );
  const queue = options.queues.find((candidate) => candidate.voice);
  expect(number, 'the managed number').toBeTruthy();
  expect(queue, 'a queue that takes calls').toBeTruthy();
  const bots = await voiceBots(call);
  note('bots', bots);

  const listed = (await call('GET', '/api/v1/voice-prompts')) as {
    prompts: { id: string; name: string }[];
  };
  const prompt = async (file: string) => {
    const name = `Trial ${file}`;
    const existing = listed.prompts.find((candidate) => candidate.name === name);
    if (existing) return existing.id;
    const wav = readFileSync(resolve(need('VOICE_BOT_TRIAL_PROMPTS'), `${file}.wav`));
    const path = `/api/v1/voice-prompts?${new URLSearchParams({ name, language: 'th' })}`;
    return ((await call('POST', path, wav)) as { id: string }).id;
  };
  const audio = (id: string) => ({ th: [id] });
  const clips = {
    menu: await prompt('bot menu'),
    goodbye: await prompt('goodbye'),
    sorry: await prompt('bot sorry'),
  };
  const edge = (from: string, portId: string, to: string) => ({
    edgeId: `${from}-${portId}`,
    source: { nodeId: from, portId },
    target: { nodeId: to },
  });
  const scenario = (nodeId: string, value: string) => ({
    nodeId,
    type: 'SETVAR',
    config: { assignments: [{ var: 'scenario', value: { value } }] },
  });
  const bot = (nodeId: string, participantId: string) => ({
    nodeId,
    type: 'BOT',
    config: {
      participantId,
      inputs: [{ name: 'scenario', var: 'scenario' }],
      outputs: [{ name: 'intent', var: 'intent' }],
      turnTimeoutSec: 15,
      sessionTimeoutSec: 120,
    },
  });
  const botExits = (nodeId: string) => [
    edge(nodeId, 'resolved', 'bye'),
    edge(nodeId, 'handoff', 'toQueue'),
    edge(nodeId, 'failed', 'sorry'),
    edge(nodeId, 'timeout', 'sorry'),
  ];
  const created = (await call('POST', '/api/v1/flows', {
    name: `Trial voice bot ${stamp}`,
    description: 'Solo trial (voice-bot-trial.spec.ts)',
    family: 'VOICE',
    document: {
      schemaVersion: 'FLOW_AUTHORING_V1',
      family: 'VOICE',
      variables: [
        { key: 'scenario', type: 'string', label: 'Scenario' },
        { key: 'intent', type: 'string', label: 'Intent', showToAgent: true, reportable: true },
      ],
      trigger: { nodeId: 'start', type: 'TRIGGER' },
      nodes: [
        {
          nodeId: 'menu',
          type: 'COLLECT',
          config: {
            mode: 'MENU',
            audio: audio(clips.menu),
            options: [
              { portId: 'resolved', key: '1', label: 'Resolved' },
              { portId: 'handoff', key: '2', label: 'Handoff' },
              { portId: 'hangup', key: '3', label: 'Hangs up' },
              { portId: 'noanswer', key: '4', label: 'No answer' },
              { portId: 'left', key: '5', label: 'Caller leaves' },
            ],
            timeoutSec: 6,
            maxAttempts: 2,
          },
        },
        scenario('sResolved', 'resolved'),
        scenario('sHandoff', 'handoff'),
        scenario('sHangup', 'none'),
        scenario('sNoAnswer', 'none'),
        scenario('sLeft', 'none'),
        bot('botTalks', bots.talks),
        bot('botHangsUp', bots.hangsUp),
        bot('botNoAnswer', bots.noAnswer),
        {
          nodeId: 'toQueue',
          type: 'QUEUE',
          config: {
            queue: { value: queue!.id },
            waiting: { maxWaitSec: 30, audio: audio(clips.menu) },
          },
        },
        { nodeId: 'bye', type: 'END', config: { audio: audio(clips.goodbye) } },
        { nodeId: 'sorry', type: 'END', config: { audio: audio(clips.sorry) } },
      ],
      edges: [
        edge('start', 'next', 'menu'),
        edge('menu', 'resolved', 'sResolved'),
        edge('menu', 'handoff', 'sHandoff'),
        edge('menu', 'hangup', 'sHangup'),
        edge('menu', 'noanswer', 'sNoAnswer'),
        edge('menu', 'left', 'sLeft'),
        edge('menu', 'noMatch', 'bye'),
        edge('menu', 'timeout', 'bye'),
        edge('sResolved', 'next', 'botTalks'),
        edge('sHandoff', 'next', 'botTalks'),
        edge('sLeft', 'next', 'botTalks'),
        edge('sHangup', 'next', 'botHangsUp'),
        edge('sNoAnswer', 'next', 'botNoAnswer'),
        ...botExits('botTalks'),
        ...botExits('botHangsUp'),
        ...botExits('botNoAnswer'),
        edge('toQueue', 'failed', 'sorry'),
      ],
      settings: { fallbackNodeId: 'toQueue' },
    },
  })) as { id: string };
  await call('POST', `/api/v1/flows/${created.id}/publish`, { note: 'trial' });
  const flowId = created.id;
  const bind = async (to: string | null) => {
    const current = (
      (await call('GET', '/api/v1/flows/options')) as { entries: Entry[] }
    ).entries.find((entry) => entry.id === number!.id)!;
    if (current.flowId === to) return;
    await call('PUT', `/api/v1/flows/entries/VOICE_DESTINATION/${number!.id}`, {
      expectedRevision: current.revision,
      flowId: to,
    });
  };

  const seen = new Set<string>();
  const run = async (done: (candidate: Run) => boolean, timeout: number) => {
    let found: Run | undefined;
    await expect
      .poll(
        async () => {
          const { items } = (await call('GET', `/api/v1/flows/${flowId}/runs?days=1`)) as {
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
    const full = (await call('GET', `/api/v1/flows/${flowId}/runs/${id}`)) as Run;
    note(`${name}.trace`, full.trace);
    return full;
  };
  const at = (nodeId: string) => (candidate: Run) => candidate.nodeId === nodeId;
  const ended = (candidate: Run) => candidate.outcome !== null;
  const took = (full: Run, nodeId: string, port: string) =>
    full.trace!.some((entry) => entry.nodeId === nodeId && entry.port === port);
  /** the carrier's log lines of one bot; a call is found by the lines after `mark` and followed by its session */
  const callsOf = (bot: string) => botCalls().filter((line) => line.includes(`voice-bot ${bot} `));
  const mark = (bot: string) => callsOf(bot).at(-1) ?? '';
  const callLine = async (bot: string, before: string) => {
    let line = '';
    await expect
      .poll(
        () => {
          const lines = callsOf(bot);
          const fresh = lines.slice(lines.lastIndexOf(before) + 1);
          line = fresh.find((candidate) => !candidate.includes(' ended ')) ?? '';
          return line !== '';
        },
        { timeout: 30_000, intervals: [1_000] },
      )
      .toBe(true);
    return line;
  };
  const sessionOf = (line: string) => /session=([0-9a-f-]{36})/.exec(line)?.[1] ?? 'none';
  /** the bot's call of this session has ended on the carrier */
  const botHungUp = (bot: string, line: string) =>
    expect
      .poll(
        () =>
          callsOf(bot).some(
            (entry) => entry.includes(sessionOf(line)) && entry.includes(' ended '),
          ),
        { timeout: 15_000 },
      )
      .toBe(true);
  const pick = async (key: string) => {
    phone('dial', DID);
    await run(at('menu'), 30_000);
    await admin.waitForTimeout(1_500);
    phone('sndcode', key);
  };
  const report: Record<string, unknown> = {};

  try {
    await bind(flowId);
    await admin.goto(`${consoleOrigin}/?tenant=demo&view=flows&flow=${flowId}`);
    await admin.waitForTimeout(3_000);
    await admin.screenshot({ path: resolve(shots, '01-designer.png') });

    if (steps.includes('resolved')) {
      const before = mark('021000099');
      await pick('1');
      const line = await callLine('021000099', before);
      note('resolved.carrier', line);
      // the call carries the session and the tenant's number, never the customer's
      expect(line).toMatch(/session=[0-9a-f-]{36} from=021000011/);
      const { id } = await run(ended, 60_000);
      const full = await detail('resolved', id);
      expect(took(full, 'botTalks', 'resolved')).toBe(true);
      expect(full.outcome).toBe('ENDED');
      const start = botStarts().find((entry) => line.includes(entry.sessionId));
      note('resolved.botStart', start);
      expect(start?.inputs).toEqual(['scenario']);
      expect(start?.replyUrl).toBe(true);
      // D-Contact hung the bot up once the result came
      await botHungUp('021000099', line);
      heard('resolved');
      report.resolved = 'ok';
    }

    if (steps.includes('handoff')) {
      const before = mark('021000099');
      await pick('2');
      await callLine('021000099', before);
      const { id } = await run(ended, 60_000);
      const full = await detail('handoff', id);
      expect(took(full, 'botTalks', 'handoff')).toBe(true);
      expect(full.outcome).toBe('QUEUED');
      await admin.waitForTimeout(5_000);
      phone('hangup');
      await admin.waitForTimeout(2_000);
      heard('handoff');
      report.handoff = 'ok';
    }

    if (steps.includes('hangup')) {
      const before = mark('021000098');
      await pick('3');
      await callLine('021000098', before);
      const { id } = await run(ended, 60_000);
      const full = await detail('hangup', id);
      expect(took(full, 'botHangsUp', 'failed')).toBe(true);
      expect(full.outcome).toBe('ENDED');
      await admin.waitForTimeout(2_000);
      heard('hangup');
      report.hangup = 'ok';
    }

    if (steps.includes('noanswer')) {
      const before = mark('021000097');
      await pick('4');
      const line = await callLine('021000097', before);
      const started = Date.now();
      const { id } = await run(ended, 90_000);
      note('noanswer.afterMs', Date.now() - started);
      const full = await detail('noanswer', id);
      expect(took(full, 'botNoAnswer', 'failed') || took(full, 'botNoAnswer', 'timeout')).toBe(
        true,
      );
      // the ringing call to the bot was cancelled
      await botHungUp('021000097', line);
      report.noanswer = 'ok';
    }

    if (steps.includes('left')) {
      const before = mark('021000099');
      await pick('5');
      const line = await callLine('021000099', before);
      await admin.waitForTimeout(4_000);
      phone('hangup');
      await botHungUp('021000099', line);
      const { id } = await run(ended, 30_000);
      const full = await detail('left', id);
      expect(full.outcome).toBe('ABANDONED');
      await expect.poll(botChannels, { timeout: 15_000 }).toBe(0);
      report.left = 'ok';
    }
  } finally {
    phone('hangup');
    note('report', report);
    await admin.reload();
    await admin.waitForTimeout(3_000);
    await bind(null);
  }
});
