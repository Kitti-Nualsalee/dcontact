/** #1248: voice flows on managed calls, against a real database and a recorded telephone line. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Prisma, PrismaClient } from '@d-contact/db';
import { normalizeC360Phone } from '@d-contact/contact-points';
import { compileFlow } from '@d-contact/flow-engine';
import type { ManagedVoiceFlowPort } from './managed-voice-flow.js';
import { FAREWELL_TOKEN, WAITING_TOKEN } from './managed-voice-flow.js';
import { ManagedVoiceRuntime } from './managed-voice-runtime.js';
import type {
  ManagedVoiceDirectCommand,
  ManagedVoiceDirectPort,
} from './managed-voice-contracts.js';

// #1372 6g a flow survey keys its customers with this secret; without it no survey is asked
process.env.FLOW_SURVEY_KEY_SECRET ??= 'flow-survey-integration-test-secret-0123456789';

const applicationUrl =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';
const client = () => new PrismaClient({ datasources: { db: { url: applicationUrl } } });
const NODE = 'fs-test';

type Line =
  | { do: 'answer' | 'stop' }
  | { do: 'play'; token: string; clips: readonly string[]; tone?: boolean }
  | { do: 'wait'; clips: readonly string[] }
  | { do: 'record'; voicemailId: string; maxSec: number }
  | { do: 'stopRecord'; voicemailId: string }
  | { do: 'dial'; legUuid: string; number: string; ringSec: number }
  | { do: 'join' | 'hangupLeg' | 'checkJoin'; legUuid: string };

const clipsOf = (item: Line | undefined) => (item && 'clips' in item ? item.clips : undefined);

/** Stored data as text without random ids and timestamps, which can hold any digits by chance. */
const storedText = (value: unknown) =>
  JSON.stringify(value)
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<time>');

function flowDocument(
  clips: Record<string, string>,
  queueId: string,
  maxWaitSec: number,
  identify = false,
  overflow: 'bye' | 'menu' | false = false,
  callback = false,
  voicemail = false,
  transfer = false,
) {
  const edge = (nodeId: string, portId: string, target: string) => ({
    edgeId: `${nodeId}_${portId}`,
    source: { nodeId, portId },
    target: { nodeId: target },
  });
  const document = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [
      { key: 'topic', type: 'string', showToAgent: true },
      { key: 'account', type: 'string', sensitive: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'greet',
        type: 'PLAY',
        // ids are stored as written; storage and the line use lowercase
        config: { audio: { th: [clips.greeting!.toUpperCase()] }, interruptible: true },
      },
      {
        nodeId: 'menu',
        type: 'COLLECT',
        config: {
          mode: 'MENU',
          audio: { th: [clips.menu] },
          options: [
            { portId: 'agent', key: '1' },
            { portId: 'bye', key: '2' },
            { portId: 'account', key: '3' },
          ],
          assign: 'topic',
          timeoutSec: 5,
          maxAttempts: 2,
        },
      },
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'DIGITS',
          audio: { th: [clips.ask] },
          assign: 'account',
          minDigits: 2,
          maxDigits: 4,
          terminator: '#',
          interDigitSec: 3,
          timeoutSec: 8,
          maxAttempts: 2,
        },
      },
      {
        nodeId: 'queue',
        type: 'QUEUE',
        config: {
          queue: { value: queueId },
          waiting: {
            maxWaitSec,
            audio: { th: [clips.hold] },
            timeoutAudio: { th: [clips.nobody] },
          },
        },
      },
      { nodeId: 'bye', type: 'END', config: { audio: { th: [clips.bye] } } },
    ],
    edges: [
      edge('start', 'next', 'greet'),
      edge('greet', 'next', 'menu'),
      edge('menu', 'agent', 'queue'),
      edge('menu', 'bye', 'bye'),
      edge('menu', 'account', 'ask'),
      edge('menu', 'noMatch', 'queue'),
      edge('menu', 'timeout', 'bye'),
      edge('ask', 'done', 'queue'),
      edge('ask', 'noMatch', 'queue'),
      edge('ask', 'timeout', 'bye'),
      edge('queue', 'failed', 'bye'),
      // #1372 6b nobody answered in time: the flow says goodbye itself
      ...(overflow ? [edge('queue', 'overflow', overflow)] : []),
    ],
    settings: { fallbackNodeId: 'queue' },
  };
  if (transfer)
    // #1372 6d the call goes to an outside number first: not connected = the menu as before
    return {
      ...document,
      nodes: [
        {
          nodeId: 'out',
          type: 'TRANSFER',
          config: { audio: { th: [clips.ask] }, number: '021000012', ringSec: 20 },
        },
        ...document.nodes,
      ],
      edges: [
        edge('start', 'next', 'out'),
        edge('out', 'failed', 'greet'),
        ...document.edges.filter((item) => item.source.nodeId !== 'start'),
      ],
    };
  if (voicemail)
    // #1372 6c the caller leaves a message first: kept = goodbye, not kept = the menu as before
    return {
      ...document,
      nodes: [
        {
          nodeId: 'vm',
          type: 'VOICEMAIL',
          config: { audio: { th: [clips.ask] }, maxSec: 30, queueId },
        },
        ...document.nodes,
      ],
      edges: [
        edge('start', 'next', 'vm'),
        edge('vm', 'recorded', 'bye'),
        edge('vm', 'failed', 'greet'),
        ...document.edges.filter((item) => item.source.nodeId !== 'start'),
      ],
    };
  if (callback)
    // #1372 6c the caller is offered a callback first: booked = goodbye, not booked = the menu as before
    return {
      ...document,
      nodes: [{ nodeId: 'book', type: 'CALLBACK', config: { queueId } }, ...document.nodes],
      edges: [
        edge('start', 'next', 'book'),
        edge('book', 'scheduled', 'bye'),
        edge('book', 'failed', 'greet'),
        ...document.edges.filter((item) => item.source.nodeId !== 'start'),
      ],
    };
  if (!identify) return document;
  // #1372 the caller is looked up first; found or not, the greeting follows
  return {
    ...document,
    variables: [
      ...document.variables,
      { key: 'customer', type: 'string' },
      { key: 'vip', type: 'boolean' },
    ],
    nodes: [
      {
        nodeId: 'who',
        type: 'IDENTIFY',
        config: {
          assign: [
            { field: 'name', var: 'customer' },
            { field: 'vip', var: 'vip' },
          ],
        },
      },
      ...document.nodes,
    ],
    edges: [
      edge('start', 'next', 'who'),
      edge('who', 'found', 'greet'),
      edge('who', 'notFound', 'greet'),
      ...document.edges.filter((item) => item.source.nodeId !== 'start'),
    ],
  };
}

async function fixture(
  t: test.TestContext,
  options: {
    agent?: boolean;
    flows?: boolean;
    flowQueueReady?: boolean;
    identify?: boolean;
    overflow?: 'bye' | 'menu';
    callback?: boolean;
    voicemail?: boolean;
    transfer?: boolean;
  } = {},
) {
  const owner = new PrismaClient();
  const [application, dispatch] = [client(), client()];
  t.after(() => Promise.all([owner, application, dispatch].map((db) => db.$disconnect())));
  const [tenantId, teamId, entryQueueId, flowQueueId, skillId, destinationId, flowId, versionId] =
    Array.from({ length: 8 }, () => randomUUID()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Voice flow test',
      slug: `voice-flow-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Routing' } });
  await owner.skill.create({
    data: { id: skillId, tenantId, teamId, code: 'VOICE', name: 'Voice', voiceConfigVersion: 1 },
  });
  for (const [id, name] of [
    [entryQueueId, 'Number queue'],
    [flowQueueId, 'Flow queue'],
  ] as const) {
    await owner.queue.create({
      data: {
        id,
        tenantId,
        teamId,
        name,
        channels: ['VOICE'],
        voiceConfigVersion: 1,
        voiceWrapupPolicy: 'VOICE_NOTE_V1',
        isActive: id !== flowQueueId || options.flowQueueReady !== false,
      },
    });
    await owner.queueSkill.create({ data: { tenantId, queueId: id, skillId, minLevel: 1 } });
    await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${id}::uuid)`;
  }
  const actor = randomUUID();
  await owner.user.create({
    data: {
      id: actor,
      tenantId,
      teamId,
      role: 'AGENT',
      displayName: 'Agent',
      email: `${actor}@test.invalid`,
      passwordHash: 'unused',
      extension: '1001',
    },
  });
  await owner.agentSkill.create({ data: { tenantId, userId: actor, skillId, level: 1 } });
  const agentState = (state: 'AVAILABLE' | 'OFFLINE') =>
    owner.agentStateLog.create({ data: { tenantId, userId: actor, state } });
  await agentState(options.agent ? 'AVAILABLE' : 'OFFLINE');

  const clips: Record<string, string> = {};
  for (const name of ['greeting', 'menu', 'ask', 'hold', 'nobody', 'bye']) {
    clips[name] = randomUUID();
    await owner.promptAsset.create({
      data: {
        tenantId,
        id: clips[name]!,
        name,
        language: 'th',
        durationMs: 2_000,
        sizeBytes: 100,
        sha256: 'a'.repeat(64),
        createdByUserId: actor,
        updatedByUserId: actor,
      },
    });
  }
  const document = flowDocument(
    clips,
    flowQueueId,
    120,
    options.identify,
    options.overflow,
    options.callback,
    options.voicemail,
    options.transfer,
  );
  const compiled = compileFlow(document);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const by = { createdByUserId: actor, updatedByUserId: actor };
  await owner.flow.create({
    data: { tenantId, id: flowId, name: 'Voice', family: 'VOICE', ...by },
  });
  await owner.flowVersion.create({
    data: {
      tenantId,
      id: versionId,
      flowId,
      version: 1,
      status: 'PUBLISHED',
      document: document as unknown as Prisma.InputJsonObject,
      compiled: (compiled as { compiled: object }).compiled as Prisma.InputJsonObject,
      compilerVersion: 1,
      publishedAt: new Date(),
      publishedByUserId: actor,
      ...by,
    },
  });
  await owner.flow.update({
    where: { tenantId_id: { tenantId, id: flowId } },
    data: { publishedVersionId: versionId },
  });
  await owner.voiceDestination.create({
    data: { id: destinationId, tenantId, queueId: entryQueueId, destination: '2000', flowId },
  });
  await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason,destination_pool)
    VALUES(${tenantId}::uuid,1,'UAT_EXPLICIT',10,10,10,10,'test',clock_timestamp(),'test','test',${JSON.stringify([{ destinationId, telephonyNodeId: NODE }])}::jsonb)`;

  const line: Line[] = [];
  const missing = new Set<string>();
  const broken = { wait: false };
  /** #1372 6d what the outside route says to a dial, whether a join holds (or its answer is lost), and the check */
  const outside = {
    dial: 'DIALING' as 'DIALING' | 'UNAVAILABLE',
    join: true as boolean | 'lost',
    joined: true,
  };
  let present = true;
  const flowPort: ManagedVoiceFlowPort = {
    answer: async () => {
      line.push({ do: 'answer' });
      return present ? 'DONE' : 'GONE';
    },
    play: async (_call, { token, clips: wanted, tone }) => {
      line.push({ do: 'play', token, clips: wanted, ...(tone ? { tone } : {}) });
      if (tone) return present ? 'PLAYING' : 'GONE';
      if (!present) return 'GONE';
      return wanted.every((id) => missing.has(id)) ? 'UNPLAYABLE' : 'PLAYING';
    },
    wait: async (_call, wanted) => {
      if (broken.wait) throw new Error('ESL timeout');
      line.push({ do: 'wait', clips: wanted });
      return present ? 'PLAYING' : 'GONE';
    },
    stop: async () => void line.push({ do: 'stop' }),
    exists: async () => present,
    prepare: () => undefined,
    recordVoicemail: async (_call, { voicemailId, maxSec }) => {
      line.push({ do: 'record', voicemailId, maxSec });
      return present ? 'RECORDING' : 'GONE';
    },
    stopVoicemail: async (_call, voicemailId) => void line.push({ do: 'stopRecord', voicemailId }),
    dialTransfer: async (_call, { legUuid, number, ringSec }) => {
      line.push({ do: 'dial', legUuid, number, ringSec });
      return present ? outside.dial : 'GONE';
    },
    joinTransfer: async (_call, legUuid) => {
      line.push({ do: 'join', legUuid });
      if (outside.join === 'lost') throw new Error('ESL reply lost');
      return outside.join;
    },
    transferJoined: async (_call, legUuid) => {
      line.push({ do: 'checkJoin', legUuid });
      return outside.joined;
    },
    hangupBot: async (_call, legUuid) => void line.push({ do: 'hangupLeg', legUuid }),
  };
  const commands: ManagedVoiceDirectCommand[] = [];
  const directPort: ManagedVoiceDirectPort = {
    readback: async () => ({ callerExists: true, blegExists: true }),
    execute: async (command) => {
      commands.push(command);
      return { confirmed: true };
    },
  };
  const errors: string[] = [];
  const runtimeWith = (flows: boolean) =>
    new ManagedVoiceRuntime(
      application,
      directPort,
      dispatch,
      flows ? flowPort : undefined,
      (message) => errors.push(message),
    );
  const runtime = runtimeWith(options.flows !== false);
  const callUuid = randomUUID();
  const call = { tenantId, telephonyNodeId: NODE, callUuid };
  let sequence = 0;
  const state = async () => {
    const interaction = await owner.interaction.findFirstOrThrow({
      where: { tenantId, externalId: callUuid },
    });
    const [managed] = await owner.$queryRaw<
      { phase: string | null; reason: string | null; waitSec: number }[]
    >`SELECT flow_phase AS phase,terminal_reason AS reason,
        extract(epoch FROM preanswer_deadline-first_queue_entered_at)::int AS "waitSec"
      FROM voice_managed_calls WHERE tenant_id=${tenantId}::uuid AND call_uuid=${callUuid}`;
    const run = await owner.flowRun.findFirst({
      where: { tenantId, interactionId: interaction.id },
    });
    return { interaction, managed: managed!, run };
  };
  return {
    owner,
    tenantId,
    actor,
    entryQueueId,
    flowQueueId,
    clips,
    line,
    missing,
    broken,
    outside,
    commands,
    runtime,
    runtimeWith,
    errors,
    /** every step of the flow throws from now on */
    breakFlow: () => {
      const { flow } = runtime as unknown as { flow: { environment: () => Promise<never> } };
      flow.environment = async () => {
        throw new Error('broken step');
      };
    },
    call,
    state,
    agentState,
    hangUpLine: () => void (present = false),
    created: (caller = '0812345678') =>
      runtime.handle({ ...call, type: 'call.created', destination: '2000', caller }),
    press: (digit: string) =>
      runtime.handleFlowEvent({ ...call, type: 'digit', inputId: `${++sequence}`, digit }),
    /** #1372 6d the outside leg dialled last answered or ended */
    leg: (legState: 'answered' | 'ended') => {
      const dialed = line.filter((item) => item.do === 'dial').at(-1) as { legUuid: string };
      return runtime.handleFlowEvent({
        ...call,
        type: 'bot.leg',
        legUuid: dialed.legUuid,
        state: legState,
      });
    },
    /** the sound that plays now ended */
    ended: async () => {
      const last = line.filter((item) => item.do === 'play' || item.do === 'wait').at(-1)!;
      await runtime.handleFlowEvent({
        ...call,
        type: 'playback.ended',
        token: last.do === 'play' ? last.token : WAITING_TOKEN,
        completed: true,
      });
    },
    /** lets the wait of the flow run out */
    flowTimeout: async () => {
      await owner.$executeRaw`UPDATE flow_runs SET wake_at=now()-interval '1 second',
        state=jsonb_set(state,'{wait,expiresAt}',to_jsonb(to_char(now()-interval '1 second','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
        WHERE tenant_id=${tenantId}::uuid AND wake_at IS NOT NULL`;
      await runtime.tick(tenantId, NODE);
    },
    /** moves the limit of the call's phase into the past */
    expire: () =>
      owner.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role=replica`;
        await tx.$executeRaw`UPDATE voice_managed_calls SET first_queue_entered_at=first_queue_entered_at-interval '2 hours',
          preanswer_deadline=preanswer_deadline-interval '2 hours' WHERE tenant_id=${tenantId}::uuid`;
      }),
  };
}

test('a call enters the flow answered, without a queue, and reaches an Agent through the menu', async (t) => {
  const f = await fixture(t, { agent: true });
  const result = await f.created();
  assert.equal(result?.flow, true);
  assert.deepEqual(f.line.slice(0, 1), [{ do: 'answer' }]);
  assert.deepEqual(clipsOf(f.line[1]), [f.clips.greeting]);
  let now = await f.state();
  assert.equal(now.interaction.state, 'QUEUED');
  assert.equal(now.interaction.queueId, null);
  assert.equal(now.interaction.voiceWrapupPolicy, 'VOICE_NOTE_V1');
  assert.equal(now.managed.phase, 'FLOW');
  assert.equal(now.run?.entryKind, 'VOICE_DESTINATION');
  const system = (now.run?.state as { system: Record<string, string> }).system;
  assert.equal(system.callerNumber, '0812345678');
  assert.equal(system.dialedNumber, '2000');

  // an available Agent is not offered a call that is still in its flow
  await f.runtime.tick(f.tenantId, NODE);
  assert.equal((await f.state()).interaction.agentId, null);

  await f.ended();
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.menu]);
  await f.press('1');
  assert.deepEqual(f.line.at(-1), { do: 'wait', clips: [f.clips.hold] });
  now = await f.state();
  assert.equal(now.interaction.queueId, f.flowQueueId);
  assert.equal(now.interaction.state, 'ASSIGNED', 'offered in the same turn');
  assert.equal(now.managed.phase, 'QUEUED');
  assert.equal(now.managed.waitSec, 120);
  assert.equal(now.run?.status, 'HANDED_OFF');
  const flow = (now.interaction.metadata as { flow: { attached: { variables: unknown[] } } }).flow;
  assert.equal(flow.attached.variables.length, 1);

  // the waiting sound goes on until the Agent answers
  const before = f.line.length;
  await f.ended();
  assert.equal(f.line.length, before + 1);
  await f.runtime.flushCommands(f.tenantId, NODE);
  const offer = f.commands.find((command) => command.type === 'offer.create')!;
  await f.runtime.handle({
    ...f.call,
    type: 'call.answered',
    offerId: offer.offerId!,
    agentId: offer.agentId!,
    blegUuid: offer.blegUuid,
  });
  assert.equal((await f.state()).interaction.state, 'ACTIVE');
  await f.ended();
  assert.equal(f.line.length, before + 1, 'no sound over the conversation');
  // a key during the conversation is not the flow's
  await f.press('2');
  assert.equal((await f.state()).interaction.state, 'ACTIVE');
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  assert.equal((await f.state()).interaction.state, 'WRAPUP');
});

test('the flow ends a call itself: goodbye first, then the line, resolved by automation', async (t) => {
  const f = await fixture(t);
  await f.created('anonymous');
  const { run } = await f.state();
  assert.equal(
    (run?.state as { system: Record<string, string | null> }).system.callerNumber,
    null,
    'a withheld number is no number to the flow',
  );
  await f.ended();
  await f.press('2');
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.bye]);
  await f.runtime.flushCommands(f.tenantId, NODE);
  assert.equal(f.commands.length, 0, 'the goodbye is still playing');
  await f.ended();
  const now = await f.state();
  assert.equal(now.interaction.state, 'COMPLETED');
  assert.equal(now.managed.reason, 'FLOW_ENDED');
  assert.equal(now.run?.outcome, 'ENDED');
  assert.equal(
    (now.interaction.metadata as { flow: { resolvedBy: string } }).flow.resolvedBy,
    'AUTOMATION',
  );
  await f.runtime.flushCommands(f.tenantId, NODE);
  assert.deepEqual(
    f.commands.map((command) => command.type),
    ['call.hangup'],
  );
  // the hangup that follows changes nothing
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  assert.equal((await f.state()).interaction.state, 'COMPLETED');
});

test('a sensitive number is masked once the flow is over', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.press('3'); // answers the menu while the greeting still plays
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.ask]);
  for (const key of ['4', '7', '1', '#']) await f.press(key);
  const now = await f.state();
  assert.equal(now.interaction.queueId, f.flowQueueId);
  assert.equal((now.run?.state as { vars: { account: string } }).vars.account, '[MASKED]');
  assert.ok(!storedText([now.run?.state, now.interaction.metadata]).includes('471'));
});

test('a caller who hangs up in the flow abandons it; a replayed hangup changes nothing', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.managed.reason, 'CALLER_CANCELLED');
  assert.equal(now.run?.outcome, 'ABANDONED');
  const lines = f.line.length;
  await f.press('1');
  assert.equal(f.line.length, lines);
});

test('silence runs out through the timer of the telephony node', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.ended();
  await f.ended(); // the menu prompt ended, the caller now has five seconds
  await f.flowTimeout();
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.menu], 'asked again');
  await f.ended();
  await f.flowTimeout();
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.bye]);
});

test('a file that cannot be played takes the fallback of the flow; the line is never silent', async (t) => {
  const f = await fixture(t);
  f.missing.add(f.clips.greeting!);
  await f.created();
  const now = await f.state();
  assert.equal(now.interaction.queueId, f.flowQueueId);
  assert.deepEqual(f.line.at(-1), { do: 'wait', clips: [f.clips.hold] });
});

test('a failed flow leaves the call to the queue of the number', async (t) => {
  const f = await fixture(t, { flowQueueReady: false });
  f.missing.add(f.clips.menu!).add(f.clips.bye!);
  await f.created();
  await f.ended(); // menu unplayable -> fallback queue closed -> goodbye unplayable: the flow ends the call
  let now = await f.state();
  assert.equal(now.interaction.state, 'COMPLETED');

  const g = await fixture(t);
  await g.owner
    .$executeRaw`UPDATE flow_versions SET compiled=jsonb_set(compiled,'{nodes,greet,next,next}','"nowhere"'::jsonb)
    WHERE tenant_id=${g.tenantId}::uuid`;
  await g.owner
    .$executeRaw`UPDATE flow_versions SET compiled=jsonb_set(compiled,'{fallbackNodeId}','"nowhere"'::jsonb)
    WHERE tenant_id=${g.tenantId}::uuid`;
  await g.created();
  await g.ended();
  now = await g.state();
  assert.equal(now.run?.outcome, 'FAILED');
  assert.equal(now.interaction.queueId, g.entryQueueId);
  assert.equal(now.managed.waitSec, 60);
  assert.deepEqual(g.line.at(-1), { do: 'wait', clips: [] });
});

test('the limit of the queue wait plays the closing message before the line ends', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.press('1');
  await f.expire();
  await f.runtime.tick(f.tenantId, NODE);
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.managed.reason, 'QUEUE_WAIT_EXCEEDED');
  assert.deepEqual(f.line.at(-1), {
    do: 'play',
    token: FAREWELL_TOKEN,
    clips: [f.clips.nobody],
  });
  await f.runtime.flushCommands(f.tenantId, NODE);
  assert.equal(f.commands.length, 0, 'two seconds of message and one to spare');
  await new Promise((resolve) => setTimeout(resolve, 3_100));
  await f.runtime.flushCommands(f.tenantId, NODE);
  assert.deepEqual(
    f.commands.map((command) => command.type),
    ['call.hangup'],
  );
});

test('an Agent who missed a waiting flow call is offered it again after a minute', async (t) => {
  const f = await fixture(t, { agent: true });
  await f.created();
  await f.press('1');
  const timeOut = async (seconds: number) => {
    await f.owner
      .$executeRaw`UPDATE voice_managed_offers SET assigned_at=clock_timestamp()-${seconds + 19}*interval '1 second',
      expires_at=clock_timestamp()-${seconds}*interval '1 second' WHERE tenant_id=${f.tenantId}::uuid`;
  };
  await timeOut(1);
  await f.runtime.tick(f.tenantId, NODE);
  await f.runtime.flushCommands(f.tenantId, NODE);
  await f.runtime.tick(f.tenantId, NODE);
  assert.equal((await f.state()).interaction.state, 'QUEUED', 'not again at once');
  await timeOut(61);
  await f.runtime.tick(f.tenantId, NODE);
  assert.equal((await f.state()).interaction.state, 'ASSIGNED');
});

test('after a restart: a caller who left is ended, one who waits hears the waiting sound again', async (t) => {
  const gone = await fixture(t);
  await gone.created();
  gone.hangUpLine();
  assert.deepEqual(await gone.runtimeWith(true).recoverFlowCalls([gone.call]), []);
  assert.equal((await gone.state()).interaction.state, 'ABANDONED');

  const waiting = await fixture(t);
  await waiting.created();
  await waiting.press('1');
  const before = waiting.line.length;
  await waiting.runtimeWith(true).recoverFlowCalls([waiting.call]);
  assert.deepEqual(waiting.line.slice(before), [{ do: 'wait', clips: [waiting.clips.hold] }]);
});

test('flows switched off: new calls go straight to the queue and a call in a flow is handed over', async (t) => {
  const off = await fixture(t, { flows: false });
  await off.created();
  let now = await off.state();
  assert.equal(now.interaction.queueId, off.entryQueueId);
  assert.equal(now.managed.phase, null);
  assert.equal(now.managed.waitSec, 60);
  assert.equal(now.run, null);
  assert.deepEqual(off.line, []);

  const during = await fixture(t);
  await during.created();
  await during.runtimeWith(false).tick(during.tenantId, NODE);
  now = await during.state();
  assert.equal(now.interaction.queueId, during.entryQueueId);
  assert.equal(now.run?.outcome, 'FAILED');
});

test('a call cannot stay in its flow forever', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.expire();
  await f.runtime.tick(f.tenantId, NODE);
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.managed.reason, 'FLOW_TIME_LIMIT');
  assert.equal(now.run?.outcome, 'ABANDONED');
});

test('the wait of a call is fixed except at the hand-over', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.press('1');
  await assert.rejects(
    f.owner
      .$executeRaw`UPDATE voice_managed_calls SET preanswer_deadline=preanswer_deadline+interval '1 minute' WHERE tenant_id=${f.tenantId}::uuid`,
    /MANAGED_RUNTIME_IMMUTABLE/,
  );
});

test('a waiting sound that could not start is started again by the node', async (t) => {
  const f = await fixture(t);
  await f.created();
  f.broken.wait = true;
  await f.press('1');
  await f.runtime.tick(f.tenantId, NODE);
  assert.equal(f.line.filter((item) => item.do === 'wait').length, 0);
  f.broken.wait = false;
  await f.runtime.tick(f.tenantId, NODE);
  await f.runtime.tick(f.tenantId, NODE);
  assert.deepEqual(
    f.line.filter((item) => item.do === 'wait'),
    [{ do: 'wait', clips: [f.clips.hold] }],
    'once',
  );
});

test('a call created twice, or found in its flow after a restart, is answered again', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.created();
  await f.runtimeWith(true).recoverFlowCalls([f.call]);
  assert.equal(f.line.filter((item) => item.do === 'answer').length, 3);
  assert.equal((await f.state()).managed.phase, 'FLOW');
});

test('a flow that cannot even start leaves the call to the queue of the number', async (t) => {
  const f = await fixture(t);
  await f.owner.$executeRaw`UPDATE flow_versions SET compiled='{"family":"VOICE"}'::jsonb
    WHERE tenant_id=${f.tenantId}::uuid`;
  await f.created();
  const now = await f.state();
  assert.equal(now.interaction.queueId, f.entryQueueId);
  assert.equal(now.managed.phase, null);
  assert.equal(now.run, null);
  assert.equal(
    (now.interaction.metadata as { flow: { failed: string } }).flow.failed,
    'START_FAILED',
  );
  assert.equal(f.errors.length, 1);
});

test('a step that breaks sends the caller to the queue of the number and drops what was entered', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.press('3');
  for (const key of ['4', '7']) await f.press(key);
  f.breakFlow();
  await f.press('1');
  const now = await f.state();
  assert.equal(now.interaction.state, 'QUEUED');
  assert.equal(now.interaction.queueId, f.entryQueueId);
  assert.equal(now.managed.phase, 'QUEUED');
  assert.equal(now.run?.outcome, 'FAILED');
  assert.deepEqual((now.run?.state as { vars: object; wait: null }).vars, {});
  assert.deepEqual(f.line.at(-1), { do: 'wait', clips: [] });
  assert.equal(f.errors.length, 1);
});

test('a caller who hangs up is closed even when the flow can no longer be stepped', async (t) => {
  const f = await fixture(t);
  await f.created();
  f.breakFlow();
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.ok(now.run?.endedAt);
});

test('a call whose node never came back is closed by another node, its numbers masked', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.press('3');
  for (const key of ['4', '7']) await f.press(key);
  await f.runtime.tick(f.tenantId, 'fs-other');
  assert.equal((await f.state()).interaction.state, 'QUEUED', 'still the work of its own node');
  await f.expire();
  await f.runtime.tick(f.tenantId, 'fs-other');
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.ok(now.run?.endedAt);
  const { vars, wait } = now.run!.state as { vars: object; wait?: unknown };
  assert.ok(!JSON.stringify([vars, wait ?? null]).includes('47'));
});

test('a closing message that cannot be played rings until the line ends', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.press('1');
  f.missing.add(f.clips.nobody!);
  await f.expire();
  await f.runtime.tick(f.tenantId, NODE);
  assert.deepEqual(f.line.at(-1), { do: 'wait', clips: [] });
});

test('switching flows off clears the keys of a number the caller was entering', async (t) => {
  const f = await fixture(t);
  await f.created();
  for (const key of ['3', '4', '7']) await f.press(key);
  await f.runtimeWith(false).tick(f.tenantId, NODE);
  const state = (await f.state()).run?.state as { wait: unknown; vars: object };
  assert.equal(state.wait, null);
  assert.deepEqual(state.vars, {});
});

test('AM2.3 the hours of the queue count only when no flow takes the call', async (t) => {
  const closeEntryQueue = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const id = randomUUID();
    await f.owner.businessHours.create({
      data: {
        id,
        tenantId: f.tenantId,
        name: id,
        timezone: 'Asia/Bangkok',
        weekly: [],
        status: 'ACTIVE',
      },
    });
    await f.owner.$executeRaw`UPDATE voice_managed_queue_policies SET business_hours_id=${id}::uuid
      WHERE tenant_id=${f.tenantId}::uuid AND queue_id=${f.entryQueueId}::uuid`;
  };
  const bound = await fixture(t);
  await closeEntryQueue(bound);
  await bound.created();
  assert.equal((await bound.state()).managed.phase, 'FLOW');
  const broken = await fixture(t);
  await closeEntryQueue(broken);
  await broken.owner.$executeRaw`UPDATE flow_versions SET compiled='{"family":"VOICE"}'::jsonb
    WHERE tenant_id=${broken.tenantId}::uuid`;
  await broken.created();
  const ended = await broken.state();
  assert.equal(ended.interaction.state, 'ABANDONED');
  assert.equal(ended.managed.reason, 'QUEUE_CLOSED');
});

/** #1372 a number kept on a Customer 360 profile, normalized as the profile keeps it */
async function keepNumber(
  f: Awaited<ReturnType<typeof fixture>>,
  contactId: string,
  raw: string,
  state: 'ACTIVE' | 'RETIRED' = 'ACTIVE',
) {
  const commandId = randomUUID();
  await f.owner.c360ProfileCommand.create({
    data: {
      tenantId: f.tenantId,
      actorIdentityKey: 'fixture',
      commandId,
      action: 'FIXTURE',
      resourceType: 'CONTACT',
      payloadDigest: 'a'.repeat(64),
      normalizationContractVersion: 'test',
    },
  });
  const phone = normalizeC360Phone(raw, 'TH');
  const retired = state === 'RETIRED';
  await f.owner
    .$executeRaw`INSERT INTO c360_contact_points (id,tenant_id,contact_id,kind,raw_value,normalized_value,
      normalization_version,state,source_kind,created_actor_identity_key,created_command_id,retired_at,
      retired_actor_identity_key,retired_command_id)
    VALUES (${randomUUID()}::uuid,${f.tenantId}::uuid,${contactId}::uuid,'PHONE',${raw},${phone.normalizedValue},
      ${phone.normalizationVersion},${state},'PROFILE_COMMAND','fixture',${commandId}::uuid,
      ${retired ? new Date() : null},${retired ? 'fixture' : null},${retired ? commandId : null}::uuid)`;
}

async function head(
  f: Awaited<ReturnType<typeof fixture>>,
  contactId: string,
  state: 'ACTIVE' | 'MERGED' | 'AMBIGUOUS',
  canonicalContactId = contactId,
) {
  await f.owner.c360IdentityHead.create({
    data: {
      tenantId: f.tenantId,
      contactId,
      state,
      canonicalContactId,
      stateDigest: '0'.repeat(64),
    },
  });
}

const whoPorts = async (f: Awaited<ReturnType<typeof fixture>>) =>
  ((await f.state()).run?.state as { trace: { nodeId: string; port?: string }[] }).trace
    .filter((entry) => entry.nodeId === 'who')
    .map((entry) => entry.port);

test('#1372 the flow knows a caller kept in Customer 360 by either form of the number, merged or not', async (t) => {
  const f = await fixture(t, { identify: true });
  const vars = async () => ((await f.state()).run?.state as { vars: Record<string, unknown> }).vars;
  const [oldContact, contact] = [randomUUID(), randomUUID()];
  await f.owner.contact.createMany({
    data: [
      { id: oldContact, tenantId: f.tenantId, displayName: 'Old record' },
      { id: contact, tenantId: f.tenantId, displayName: ' Somchai ', vip: true },
    ],
  });
  // the duplicate that made someone merge: one record by the local form, the other by the international one
  await keepNumber(f, oldContact, '+66812345678');
  await keepNumber(f, contact, '081-234-5678');
  await head(f, oldContact, 'MERGED', contact);
  await f.created('0812345678');
  assert.deepEqual(await whoPorts(f), ['found'], 'two records, one customer');
  assert.equal((await vars()).customer, 'Somchai');
  assert.equal((await vars()).vip, true);
  const interaction = (await f.state()).interaction;
  assert.equal(interaction.contactId, null, 'the call is not linked to the customer');
});

test('#1372 a number Customer 360 no longer uses, or a customer under review, is not found', async (t) => {
  for (const [state, headState] of [
    ['RETIRED', 'ACTIVE'],
    ['ACTIVE', 'AMBIGUOUS'],
  ] as const) {
    const f = await fixture(t, { identify: true });
    const contact = randomUUID();
    await f.owner.contact.create({
      data: { id: contact, tenantId: f.tenantId, displayName: 'Someone' },
    });
    await keepNumber(f, contact, '0812345678', state);
    await head(f, contact, headState);
    // the raw identity row is no fallback
    await f.owner.contactIdentity.create({
      data: { tenantId: f.tenantId, contactId: contact, type: 'PHONE', value: '0812345678' },
    });
    await f.created('0812345678');
    assert.deepEqual(await whoPorts(f), ['notFound'], `${state} / ${headState}`);
  }
});

test('#1372 a withheld or unknown number is not found', async (t) => {
  for (const caller of ['anonymous', '0899999999']) {
    const f = await fixture(t, { identify: true });
    await f.created(caller);
    const run = (await f.state()).run?.state as {
      vars: Record<string, unknown>;
      trace: { nodeId: string; port?: string }[];
    };
    assert.deepEqual(
      run.trace.filter((entry) => entry.nodeId === 'who').map((entry) => entry.port),
      ['notFound'],
    );
    assert.equal(run.vars.customer, null);
  }
});

/** #1372 6b the wait in the queue has just run out (a node that is alive sees it within a second) */
const waitRunsOut = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.owner.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role=replica`;
    await tx.$executeRaw`UPDATE voice_managed_calls SET
      first_queue_entered_at=first_queue_entered_at-(preanswer_deadline-clock_timestamp())-interval '1 second',
      preanswer_deadline=clock_timestamp()-interval '1 second' WHERE tenant_id=${f.tenantId}::uuid`;
  });

test('#1372 6b nobody answered in time: the flow takes the call back by overflow, without the closing message', async (t) => {
  const f = await fixture(t, { agent: true, overflow: 'bye' });
  await f.created();
  await f.ended();
  await f.press('1');
  let now = await f.state();
  assert.equal(now.interaction.state, 'ASSIGNED');
  assert.equal(now.run?.status, 'SUSPENDED', 'the flow waits with the call');
  await f.runtime.flushCommands(f.tenantId, NODE);
  const offer = f.commands.find((command) => command.type === 'offer.create')!;
  f.commands.length = 0;
  await waitRunsOut(f);
  await f.runtime.tick(f.tenantId, NODE);
  now = await f.state();
  assert.equal(now.managed.phase, 'FLOW', 'back in its flow');
  assert.equal(now.managed.reason, null);
  assert.equal(now.interaction.state, 'QUEUED');
  assert.equal(now.interaction.queueId, null);
  assert.equal(now.interaction.agentId, null, 'the Agent who was rung is let go');
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.bye], 'the goodbye, not the closing message');
  assert.equal(
    f.line.some((item) => item.do === 'play' && item.clips.includes(f.clips.nobody)),
    false,
  );
  await f.runtime.flushCommands(f.tenantId, NODE);
  assert.deepEqual(
    f.commands.map((command) => command.type),
    ['offer.cancel'],
  );
  const [cancelled] = await f.owner.$queryRaw<{ outcome: string }[]>`
    SELECT outcome FROM voice_managed_offers WHERE tenant_id=${f.tenantId}::uuid`;
  assert.equal(
    cancelled?.outcome,
    'CANCELLED',
    'the queue gave up, not the Agent: no missed offer',
  );
  const resumed = await f.owner.interactionEvent.findFirst({
    where: { tenantId: f.tenantId, type: 'interaction.flow_resumed' },
  });
  assert.deepEqual(resumed?.payload, { reason: 'QUEUE_WAIT_EXCEEDED', fromQueueId: f.flowQueueId });
  const latest = await f.owner.agentStateLog.findFirst({
    where: { tenantId: f.tenantId, userId: f.actor },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.equal(latest?.state, 'AVAILABLE', 'the Agent who was rung is free again');
  // the Agent's late answer is not the call's
  await f.runtime.handle({
    ...f.call,
    type: 'call.answered',
    offerId: offer.offerId!,
    agentId: offer.agentId!,
    blegUuid: offer.blegUuid,
  });
  assert.notEqual((await f.state()).interaction.state, 'ACTIVE');
  await f.ended();
  now = await f.state();
  // owner (#1372 answer 3): the queue lost the call; the goodbye of the flow does not make it automation
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.interaction.queueId, f.flowQueueId);
  assert.equal(now.managed.reason, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(
    (now.interaction.metadata as { flow: { resolvedBy?: string } }).flow.resolvedBy,
    undefined,
  );
  assert.equal(now.run?.outcome, 'ENDED');
});

test('#1372 6b an Agent who answers in time ends the flow that waited with the call', async (t) => {
  const f = await fixture(t, { agent: true, overflow: 'bye' });
  await f.created();
  await f.ended();
  await f.press('1');
  await f.runtime.flushCommands(f.tenantId, NODE);
  const offer = f.commands.find((command) => command.type === 'offer.create')!;
  await f.runtime.handle({
    ...f.call,
    type: 'call.answered',
    offerId: offer.offerId!,
    agentId: offer.agentId!,
    blegUuid: offer.blegUuid,
  });
  const now = await f.state();
  assert.equal(now.interaction.state, 'ACTIVE');
  assert.equal(now.run?.status, 'HANDED_OFF');
  assert.notEqual(now.run?.endedAt, null);
  // the wait limit passing later changes nothing
  await waitRunsOut(f);
  await f.runtime.tick(f.tenantId, NODE);
  assert.equal((await f.state()).interaction.state, 'ACTIVE');
});

test('#1372 6b a caller who hangs up while the flow waits with the call ends the run', async (t) => {
  const f = await fixture(t, { overflow: 'bye' });
  await f.created();
  await f.ended();
  await f.press('1');
  assert.equal((await f.state()).run?.status, 'SUSPENDED');
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.run?.outcome, 'ABANDONED');
});

test('#1372 6b back from the queue the flow may send the caller to a queue again', async (t) => {
  const f = await fixture(t, { overflow: 'menu' });
  await f.created();
  await f.ended();
  await f.press('1');
  await waitRunsOut(f);
  await f.runtime.tick(f.tenantId, NODE);
  let now = await f.state();
  assert.equal(now.managed.phase, 'FLOW');
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.menu], 'the menu again');
  const left = (now.interaction.metadata as { flow: { leftQueueId?: string } }).flow;
  assert.equal(left.leftQueueId, f.flowQueueId, 'reports find the queue the call left');
  await f.ended();
  await f.press('1');
  now = await f.state();
  assert.equal(now.managed.phase, 'QUEUED');
  assert.equal(now.interaction.queueId, f.flowQueueId);
  assert.equal(now.run?.status, 'SUSPENDED');
});

test('#1372 6b a caller who hangs up in the flow after the queue lost the call counts for that queue', async (t) => {
  const f = await fixture(t, { overflow: 'menu' });
  await f.created();
  await f.ended();
  await f.press('1');
  await waitRunsOut(f);
  await f.runtime.tick(f.tenantId, NODE);
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.interaction.queueId, f.flowQueueId);
  assert.equal(now.run?.outcome, 'ABANDONED');
});

test('#1372 6b a run near its time limit does not take the call back: the queue ends it with its message', async (t) => {
  const f = await fixture(t, { overflow: 'bye' });
  await f.created();
  await f.ended();
  await f.press('1');
  await f.owner.$executeRaw`UPDATE flow_runs SET created_at=created_at-interval '59 minutes'
    WHERE tenant_id=${f.tenantId}::uuid`;
  await waitRunsOut(f);
  await f.runtime.tick(f.tenantId, NODE);
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.equal(now.managed.reason, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(now.run?.outcome, 'ABANDONED');
  assert.deepEqual(f.line.at(-1), { do: 'play', token: FAREWELL_TOKEN, clips: [f.clips.nobody] });
});

test('#1372 6b a node without flows still ends the run of a call an Agent takes', async (t) => {
  const f = await fixture(t, { agent: true, overflow: 'bye' });
  await f.created();
  await f.ended();
  await f.press('1');
  await f.runtime.flushCommands(f.tenantId, NODE);
  const offer = f.commands.find((command) => command.type === 'offer.create')!;
  await f.runtimeWith(false).handle({
    ...f.call,
    type: 'call.answered',
    offerId: offer.offerId!,
    agentId: offer.agentId!,
    blegUuid: offer.blegUuid,
  });
  const now = await f.state();
  assert.equal(now.interaction.state, 'ACTIVE');
  assert.equal(now.run?.status, 'HANDED_OFF');
});

test('#1372 6b a call waiting with its flow on a node that never came back is closed, its numbers masked', async (t) => {
  const f = await fixture(t, { overflow: 'bye' });
  await f.created();
  await f.press('3');
  for (const key of ['4', '7', '1', '#']) await f.press(key);
  let now = await f.state();
  assert.equal(now.run?.status, 'SUSPENDED');
  assert.equal(now.managed.phase, 'QUEUED');
  await f.expire();
  await f.runtime.tick(f.tenantId, 'fs-other');
  now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.ok(now.run?.endedAt);
  assert.ok(!storedText([now.run?.state]).includes('471'));
});

/** #1372 6c a customer whose number is kept as an identity row the callback can dial */
async function customerWithNumber(f: Awaited<ReturnType<typeof fixture>>, number: string) {
  const contactId = randomUUID();
  await f.owner.contact.create({
    data: { id: contactId, tenantId: f.tenantId, displayName: 'Caller' },
  });
  const identity = await f.owner.contactIdentity.create({
    data: { tenantId: f.tenantId, contactId, type: 'PHONE', value: number },
  });
  return { contactId, identityId: identity.id };
}

const bookPorts = async (f: Awaited<ReturnType<typeof fixture>>) =>
  (
    (await f.state()).run?.state as { trace: { nodeId: string; port?: string; note?: string }[] }
  ).trace
    .filter((entry) => entry.nodeId === 'book')
    .map((entry) => entry.port ?? entry.note);

test('#1372 6c a known caller who asks to be called back is booked for the team of the queue', async (t) => {
  const f = await fixture(t, { callback: true });
  const customer = await customerWithNumber(f, '1990');
  await f.created('1990');
  assert.deepEqual(await bookPorts(f), ['callback-booked', 'scheduled']);
  const [callback] = await f.owner.obCallback.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(callback?.origin, 'FLOW');
  assert.equal(callback?.state, 'SCHEDULED');
  assert.equal(callback?.agentId, null, 'the team dials it');
  assert.equal(callback?.queueId, f.flowQueueId);
  assert.equal(callback?.contactId, customer.contactId);
  assert.equal(callback?.identityId, customer.identityId);
  assert.equal(callback?.createdByUserId, null);
  const interaction = (await f.state()).interaction;
  assert.equal(callback?.sourceInteractionId, interaction.id);
  const events = await f.owner.obCallbackEvent.findMany({ where: { callbackId: callback!.id } });
  assert.deepEqual(
    events.map((event) => [event.kind, event.reasonCode]),
    [['SCHEDULED', 'CALLER_REQUESTED']],
  );
  const requested = await f.owner.interactionEvent.findFirst({
    where: { interactionId: interaction.id, type: 'interaction.callback_requested' },
  });
  assert.equal((requested?.payload as { existing: boolean }).existing, false);
  // the caller is told it is booked, then the flow ends the call
  assert.ok(f.line.some((item) => clipsOf(item)?.includes(f.clips.bye!)));

  // calling again while it is open books nothing new
  await f.runtime.handle({
    ...f.call,
    callUuid: randomUUID(),
    type: 'call.created',
    destination: '2000',
    caller: '1990',
  });
  const repeated = await f.owner.interactionEvent.findMany({
    where: { tenantId: f.tenantId, type: 'interaction.callback_requested' },
    orderBy: { createdAt: 'asc' },
  });
  assert.deepEqual(
    repeated.map((event) => (event.payload as { existing: boolean }).existing),
    [false, true],
  );
  assert.equal(await f.owner.obCallback.count({ where: { tenantId: f.tenantId } }), 1);
});

test('#1372 6c a caller the flow cannot call back takes failed and nothing is booked', async (t) => {
  // unknown number, withheld number, and a customer who asked not to be called
  for (const caller of ['0899999999', 'anonymous', 'dnc']) {
    const f = await fixture(t, { callback: true });
    if (caller === 'dnc') {
      const customer = await customerWithNumber(f, '1991');
      await f.owner.cgRestriction.create({
        data: {
          tenantId: f.tenantId,
          contactId: customer.contactId,
          type: 'DNC',
          scope: 'CONTACT',
          reasonCode: 'CUSTOMER_REQUEST',
          source: 'test',
          createdBy: 'test',
        },
      });
    }
    await f.created(caller === 'dnc' ? '1991' : caller);
    const ports = await bookPorts(f);
    assert.equal(ports.at(-1), 'failed', caller);
    assert.match(String(ports[0]), caller === 'dnc' ? /RESTRICTED/ : /NO_CUSTOMER_NUMBER/, caller);
    assert.equal(await f.owner.obCallback.count({ where: { tenantId: f.tenantId } }), 0);
    // the caller goes on in the flow: the greeting plays
    assert.ok(
      f.line.some((item) => clipsOf(item)?.includes(f.clips.greeting!)),
      caller,
    );
  }
});

test('#1372 6c a merged customer is called back on the record they are now, never a record merged away', async (t) => {
  const f = await fixture(t, { callback: true });
  const [merged, canonical] = [randomUUID(), randomUUID()];
  await f.owner.contact.createMany({
    data: [
      { id: merged, tenantId: f.tenantId, displayName: 'Old record' },
      { id: canonical, tenantId: f.tenantId, displayName: 'Customer' },
    ],
  });
  await head(f, merged, 'MERGED', canonical);
  await head(f, canonical, 'ACTIVE');
  // the number is still kept only on the record that was merged away
  const kept = await f.owner.contactIdentity.create({
    data: { tenantId: f.tenantId, contactId: merged, type: 'PHONE', value: '1993' },
  });
  await f.created('1993');
  assert.match(String((await bookPorts(f))[0]), /NO_CUSTOMER_NUMBER/);
  assert.equal(await f.owner.obCallback.count({ where: { tenantId: f.tenantId } }), 0);

  // once the number is kept on the customer's own record, the callback is booked there
  const identity = await f.owner.contactIdentity.update({
    where: { id: kept.id },
    data: { contactId: canonical },
  });
  await f.runtime.handle({
    ...f.call,
    callUuid: randomUUID(),
    type: 'call.created',
    destination: '2000',
    caller: '1993',
  });
  const [callback] = await f.owner.obCallback.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(callback?.contactId, canonical);
  assert.equal(callback?.identityId, identity.id);
});

const vmPorts = async (f: Awaited<ReturnType<typeof fixture>>) =>
  (
    (await f.state()).run?.state as { trace: { nodeId: string; port?: string; note?: string }[] }
  ).trace
    .filter((entry) => entry.nodeId === 'vm')
    .map((entry) => entry.port ?? entry.note);

/** the caller has been speaking for `seconds` */
const spoken = (f: Awaited<ReturnType<typeof fixture>>, seconds: number) =>
  f.owner
    .$executeRaw`UPDATE voice_voicemails SET started_at=started_at-${seconds}*interval '1 second'
    WHERE tenant_id=${f.tenantId}::uuid`;

const voicemailOf = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const [row] = await f.owner.voiceVoicemail.findMany({ where: { tenantId: f.tenantId } });
  return row;
};

test('#1372 6c a known caller leaves a message: prompt and tone, recording, # ends it, a callback carries it', async (t) => {
  const f = await fixture(t, { voicemail: true });
  const customer = await customerWithNumber(f, '1990');
  await f.created('1990');
  const prompt = f.line.find((item) => item.do === 'play');
  assert.deepEqual(clipsOf(prompt), [f.clips.ask!.toLowerCase()]);
  assert.equal((prompt as { tone?: boolean }).tone, true);
  assert.match((prompt as { token: string }).token, /\.vm$/);
  assert.equal((await voicemailOf(f))?.state, 'PROMPTING');
  // a key during the prompt does nothing
  await f.press('#');
  assert.equal((await voicemailOf(f))?.state, 'PROMPTING');

  await f.ended();
  const started = await voicemailOf(f);
  assert.equal(started?.state, 'RECORDING');
  assert.deepEqual(f.line.at(-1), { do: 'record', voicemailId: started!.id, maxSec: 30 });
  assert.equal(started?.storageKey, `voicemails/${f.tenantId}/${started!.id}.wav`);
  assert.equal(started?.telephonyPath, `${f.tenantId}/voicemails/${started!.id}.wav`);
  assert.equal(started?.telephonyNodeId, NODE);

  await spoken(f, 12);
  await f.press('#');
  assert.ok(f.line.some((item) => item.do === 'stopRecord' && item.voicemailId === started!.id));
  assert.deepEqual(await vmPorts(f), ['voicemail-kept', 'recorded']);
  const kept = await voicemailOf(f);
  assert.equal(kept?.state, 'KEPT');
  assert.ok(Math.abs(kept!.durationSec! - 12) <= 1, String(kept?.durationSec));
  const [callback] = await f.owner.obCallback.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(kept?.callbackId, callback?.id);
  assert.equal(callback?.origin, 'FLOW');
  assert.equal(callback?.contactId, customer.contactId);
  assert.equal(callback?.queueId, f.flowQueueId);
  const interaction = (await f.state()).interaction;
  const left = await f.owner.interactionEvent.findFirst({
    where: { interactionId: interaction.id, type: 'interaction.voicemail_left' },
  });
  assert.equal((left?.payload as { voicemailId: string }).voicemailId, kept!.id);
  assert.ok(f.line.some((item) => clipsOf(item)?.includes(f.clips.bye!)));
});

test('#1372 6c hanging up while speaking leaves the message; at its prompt it leaves nothing', async (t) => {
  const f = await fixture(t, { voicemail: true });
  await customerWithNumber(f, '1990');
  await f.created('1990');
  await f.ended();
  await spoken(f, 8);
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  const kept = await voicemailOf(f);
  assert.equal(kept?.state, 'KEPT');
  assert.ok(kept?.callbackId);
  const now = await f.state();
  assert.equal(now.interaction.state, 'ABANDONED');
  assert.ok(now.run?.endedAt);

  const g = await fixture(t, { voicemail: true });
  await customerWithNumber(g, '1990');
  await g.created('1990');
  await g.runtime.handle({ ...g.call, type: 'call.hangup' });
  assert.equal((await voicemailOf(g))?.state, 'DISCARDED');
  assert.equal(await g.owner.obCallback.count({ where: { tenantId: g.tenantId } }), 0);
});

test('#1372 6c a message too short, a caller who cannot be called back, a recording that fails: failed', async (t) => {
  const short = await fixture(t, { voicemail: true });
  await customerWithNumber(short, '1990');
  await short.created('1990');
  await short.ended();
  await short.press('#');
  assert.deepEqual(await vmPorts(short), ['voicemail-failed:EMPTY', 'failed']);
  assert.equal((await voicemailOf(short))?.state, 'DISCARDED');
  assert.equal(await short.owner.obCallback.count({ where: { tenantId: short.tenantId } }), 0);
  assert.ok(short.line.some((item) => clipsOf(item)?.includes(short.clips.greeting!)));

  // an unknown number is told before the caller speaks in vain
  const unknown = await fixture(t, { voicemail: true });
  await unknown.created('0899999999');
  assert.deepEqual(await vmPorts(unknown), ['voicemail-failed:NO_CUSTOMER_NUMBER', 'failed']);
  assert.equal(await voicemailOf(unknown), undefined);
  assert.ok(!unknown.line.some((item) => item.do === 'play' && item.tone));

  const broken = await fixture(t, { voicemail: true });
  await customerWithNumber(broken, '1990');
  await broken.created('1990');
  const { flowPort } = broken.runtime as unknown as { flowPort: ManagedVoiceFlowPort };
  flowPort.recordVoicemail = async () => {
    throw new Error('ESL timeout');
  };
  await broken.ended();
  assert.deepEqual(await vmPorts(broken), ['voicemail-failed:RECORD_FAILED', 'failed']);
  assert.equal((await voicemailOf(broken))?.state, 'DISCARDED');
});

test('#1372 6c the message ends at its time limit and is kept', async (t) => {
  const f = await fixture(t, { voicemail: true });
  await customerWithNumber(f, '1990');
  await f.created('1990');
  await f.ended();
  await spoken(f, 31);
  await f.owner.$executeRaw`UPDATE flow_runs SET wake_at=now()-interval '1 second'
    WHERE tenant_id=${f.tenantId}::uuid AND wake_at IS NOT NULL`;
  await f.runtime.tick(f.tenantId, NODE);
  const kept = await voicemailOf(f);
  assert.equal(kept?.state, 'KEPT');
  assert.equal(kept?.durationSec, 30);
  assert.ok(f.line.some((item) => item.do === 'stopRecord'));
  assert.deepEqual(await vmPorts(f), ['voicemail-kept', 'recorded']);
});

const transferPorts = async (f: Awaited<ReturnType<typeof fixture>>) =>
  (
    (await f.state()).run?.state as { trace: { nodeId: string; port?: string; note?: string }[] }
  ).trace
    .filter((entry) => entry.nodeId === 'out')
    .map((entry) => entry.port ?? entry.note);

const transferOf = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const [row] = await f.owner.voiceFlowTransfer.findMany({ where: { tenantId: f.tenantId } });
  return row;
};

test('#1372 6d the prompt, then the number rings; once it answers the caller is joined and the flow is over', async (t) => {
  const f = await fixture(t, { transfer: true });
  await f.created();
  const prompt = f.line.find((item) => item.do === 'play') as { token: string };
  assert.match(prompt.token, /\.xfer$/);
  assert.equal((await transferOf(f))?.state, 'PROMPTING');
  await f.ended();
  const dial = f.line.find((item) => item.do === 'dial') as { legUuid: string };
  assert.deepEqual(f.line.slice(-2), [
    { do: 'dial', legUuid: dial.legUuid, number: '021000012', ringSec: 20 },
    { do: 'wait', clips: [] },
  ]);
  // a key while it rings does nothing
  const lines = f.line.length;
  await f.press('1');
  assert.equal(f.line.length, lines);
  await f.leg('answered');
  assert.ok(f.line.some((item) => item.do === 'join' && item.legUuid === dial.legUuid));
  const now = await f.state();
  assert.equal((await transferOf(f))?.state, 'JOINED');
  assert.equal(now.run?.outcome, 'TRANSFERRED');
  assert.equal(now.interaction.state, 'COMPLETED');
  assert.equal(now.managed.reason, 'TRANSFERRED_OUT');
  const flow = (now.interaction.metadata as { flow: Record<string, string> }).flow;
  assert.equal(flow.resolvedBy, 'TRANSFER_OUT');
  assert.equal(flow.transferredTo, '021000012');
  await f.runtime.flushCommands(f.tenantId, NODE);
  assert.deepEqual(f.commands, [], 'the joined call is not hung up');
  // its end later changes nothing
  await f.leg('ended');
  await f.runtime.handle({ ...f.call, type: 'call.hangup', hangupInitiator: 'caller' });
  assert.equal((await f.state()).interaction.state, 'COMPLETED');
  assert.equal((await f.state()).managed.reason, 'TRANSFERRED_OUT');
});

test('#1372 6d a number that does not answer, cannot be called or cannot be joined goes on by failed', async (t) => {
  // ended while ringing (busy, declined)
  const busy = await fixture(t, { transfer: true });
  await busy.created();
  await busy.ended();
  await busy.leg('ended');
  assert.deepEqual(await transferPorts(busy), ['transfer-failed:NOT_CONNECTED', 'failed']);
  assert.equal((await transferOf(busy))?.state, 'FAILED');
  assert.deepEqual(clipsOf(busy.line.at(-1)), [busy.clips.greeting!.toLowerCase()]);

  // the tenant may not call it: the leg never existed
  const refused = await fixture(t, { transfer: true });
  refused.outside.dial = 'UNAVAILABLE';
  await refused.created();
  await refused.ended();
  assert.deepEqual(await transferPorts(refused), ['transfer-failed:NOT_PLACED', 'failed']);

  // rings past its time: the leg is hung up
  const silent = await fixture(t, { transfer: true });
  await silent.created();
  await silent.ended();
  await silent.owner
    .$executeRaw`UPDATE voice_flow_transfers SET dialed_at=dialed_at-interval '1 minute' WHERE tenant_id=${silent.tenantId}::uuid`;
  await silent.owner
    .$executeRaw`UPDATE flow_runs SET wake_at=now()-interval '1 second' WHERE tenant_id=${silent.tenantId}::uuid`;
  await silent.runtime.tick(silent.tenantId, NODE);
  assert.deepEqual(await transferPorts(silent), ['transfer-failed:NOT_ANSWERED', 'failed']);
  assert.ok(silent.line.some((item) => item.do === 'hangupLeg'));

  // answered but the join does not hold: the leg goes and its end fails the step
  const lost = await fixture(t, { transfer: true });
  lost.outside.join = false;
  await lost.created();
  await lost.ended();
  await lost.leg('answered');
  assert.ok(lost.line.some((item) => item.do === 'hangupLeg'));
  assert.equal((await transferOf(lost))?.state, 'ANSWERED');
  await lost.leg('ended');
  assert.deepEqual(await transferPorts(lost), ['transfer-failed:NOT_CONNECTED', 'failed']);
  assert.equal((await lost.state()).interaction.state, 'QUEUED', "the caller is still the flow's");
});

test('#1372 6d a caller who hangs up while the number rings abandons the flow; a late answer is not joined', async (t) => {
  const f = await fixture(t, { transfer: true });
  await f.created();
  await f.ended();
  await f.runtime.handle({ ...f.call, type: 'call.hangup', hangupInitiator: 'caller' });
  const transfer = await transferOf(f);
  assert.equal(transfer?.state, 'FAILED');
  assert.equal(transfer?.reason, 'CALL_ENDED');
  assert.equal((await f.state()).run?.outcome, 'ABANDONED');
  await f.leg('answered');
  assert.ok(!f.line.some((item) => item.do === 'join'));
  assert.ok(
    f.line.some((item) => item.do === 'hangupLeg'),
    'the late leg is hung up',
  );
});

test('#1372 6d a join whose answer was lost is asked about before anything is hung up', async (t) => {
  const due = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await f.owner
      .$executeRaw`UPDATE voice_flow_transfers SET answered_at=answered_at-interval '11 seconds' WHERE tenant_id=${f.tenantId}::uuid`;
    await f.owner
      .$executeRaw`UPDATE flow_runs SET wake_at=now()-interval '1 second' WHERE tenant_id=${f.tenantId}::uuid`;
    await f.runtime.tick(f.tenantId, NODE);
  };
  // the caller is with the number after all: the flow is over and the call is not cut
  const held = await fixture(t, { transfer: true });
  held.outside.join = 'lost';
  await held.created();
  await held.ended();
  await held.leg('answered');
  assert.ok(!held.line.some((item) => item.do === 'hangupLeg'));
  assert.equal((await transferOf(held))?.state, 'ANSWERED');
  await due(held);
  assert.ok(held.line.some((item) => item.do === 'checkJoin'));
  assert.ok(!held.line.some((item) => item.do === 'hangupLeg'), 'a joined call is not cut');
  assert.equal((await transferOf(held))?.state, 'JOINED');
  assert.equal((await held.state()).run?.outcome, 'TRANSFERRED');

  // not joined: the leg is hung up and the step fails
  const loose = await fixture(t, { transfer: true });
  loose.outside.join = 'lost';
  loose.outside.joined = false;
  await loose.created();
  await loose.ended();
  await loose.leg('answered');
  await due(loose);
  assert.ok(loose.line.some((item) => item.do === 'hangupLeg'));
  assert.deepEqual(await transferPorts(loose), ['transfer-failed:JOIN_LOST', 'failed']);
});

test('#1372 6d a flow dropped while the number rings hangs that leg up; the caller goes to the queue', async (t) => {
  const f = await fixture(t, { transfer: true });
  await f.created();
  await f.ended();
  const dial = f.line.find((item) => item.do === 'dial') as { legUuid: string };
  f.breakFlow();
  await f.leg('ended');
  const transfer = await transferOf(f);
  assert.equal(transfer?.state, 'FAILED');
  assert.equal(transfer?.reason, 'RUN_DROPPED');
  assert.ok(f.line.some((item) => item.do === 'hangupLeg' && item.legUuid === dial.legUuid));
  assert.equal((await f.state()).interaction.queueId, f.entryQueueId);
});

/** #1372 6e the flow of the number calls a voice subflow that asks the account and says goodbye before it returns */
async function withSubflow(f: Awaited<ReturnType<typeof fixture>>) {
  const edge = (nodeId: string, portId: string, target: string) => ({
    edgeId: `${nodeId}_${portId}`,
    source: { nodeId, portId },
    target: { nodeId: target },
  });
  const subflow = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    kind: 'SUBFLOW',
    contract: { inputs: [], outputs: [{ key: 'digits' }] },
    variables: [{ key: 'digits', type: 'string', sensitive: true }],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'DIGITS',
          audio: { th: [f.clips.ask] },
          assign: 'digits',
          minDigits: 2,
          maxDigits: 4,
          terminator: '#',
          interDigitSec: 3,
          timeoutSec: 8,
          maxAttempts: 2,
        },
      },
      { nodeId: 'back', type: 'END', config: { audio: { th: [f.clips.bye] } } },
    ],
    edges: [
      edge('start', 'next', 'ask'),
      edge('ask', 'done', 'back'),
      edge('ask', 'noMatch', 'back'),
      edge('ask', 'timeout', 'back'),
    ],
    settings: { fallbackNodeId: 'back' },
  };
  const subflowId = randomUUID();
  const main = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [{ key: 'account', type: 'string', sensitive: true }],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'who',
        type: 'SUBFLOW',
        config: { flowId: subflowId, outputs: [{ key: 'digits', var: 'account' }] },
      },
      {
        nodeId: 'queue',
        type: 'QUEUE',
        config: {
          queue: { value: f.flowQueueId },
          waiting: { maxWaitSec: 120, audio: { th: [f.clips.hold] } },
        },
      },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [f.clips.nobody] } } },
    ],
    edges: [
      edge('start', 'next', 'who'),
      edge('who', 'done', 'queue'),
      edge('queue', 'failed', 'sorry'),
    ],
    settings: { fallbackNodeId: 'sorry' },
  };
  const by = { createdByUserId: f.actor, updatedByUserId: f.actor };
  const subCompiled = compileFlow(subflow);
  assert.equal(subCompiled.ok, true, JSON.stringify(subCompiled.diagnostics));
  const subVersion = randomUUID();
  await f.owner.flow.create({
    data: {
      tenantId: f.tenantId,
      id: subflowId,
      name: 'Account',
      family: 'VOICE',
      kind: 'SUBFLOW',
      ...by,
    },
  });
  await f.owner.flowVersion.create({
    data: {
      tenantId: f.tenantId,
      id: subVersion,
      flowId: subflowId,
      version: 1,
      status: 'PUBLISHED',
      document: subflow as unknown as Prisma.InputJsonObject,
      compiled: (subCompiled as { compiled: object }).compiled as Prisma.InputJsonObject,
      compilerVersion: 1,
      publishedAt: new Date(),
      publishedByUserId: f.actor,
      ...by,
    },
  });
  await f.owner.flow.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: subflowId } },
    data: { publishedVersionId: subVersion },
  });
  const mainCompiled = compileFlow(main);
  assert.equal(mainCompiled.ok, true, JSON.stringify(mainCompiled.diagnostics));
  await f.owner.$executeRaw`UPDATE flow_versions SET document=${JSON.stringify(main)}::jsonb,
    compiled=${JSON.stringify((mainCompiled as { compiled: object }).compiled)}::jsonb
    WHERE tenant_id=${f.tenantId}::uuid AND flow_id<>${subflowId}::uuid`;
  return { subflowId, subVersion };
}

test('#1372 6e a call runs a voice subflow, hears its goodbye, and goes on with what it gave back', async (t) => {
  const f = await fixture(t, { agent: true });
  const { subflowId, subVersion } = await withSubflow(f);
  await f.created();
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.ask]);
  const started = (await f.state()).run!.state as { pins?: Record<string, string> };
  assert.deepEqual(started.pins, { [subflowId]: subVersion });
  for (const key of ['4', '7', '1', '#']) await f.press(key);
  // the goodbye of the subflow plays, then the call is back in the flow of the number
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.bye]);
  await f.ended();
  const now = await f.state();
  assert.equal(now.interaction.queueId, f.flowQueueId);
  const state = now.run?.state as { vars: Record<string, unknown>; frames?: unknown[] };
  assert.deepEqual(state.frames, []);
  assert.equal(state.vars.account, '[MASKED]');
  assert.ok(!storedText([now.run?.state, now.interaction.metadata]).includes('471'));
});

test('#1372 6e a call dropped inside a subflow keeps none of the values of either flow', async (t) => {
  const f = await fixture(t);
  await withSubflow(f);
  await f.created();
  await f.press('4');
  const inside = (await f.state()).run!.state as { frames?: unknown[] };
  assert.equal(inside.frames?.length, 1);
  await f.runtimeWith(false).tick(f.tenantId, NODE);
  const now = await f.state();
  assert.equal(now.run?.outcome, 'FAILED');
  const state = now.run?.state as { vars: object; frames?: unknown };
  assert.deepEqual(state.vars, {});
  assert.equal(state.frames, undefined);
  assert.ok(!storedText([now.run?.state]).includes('"4"'));
});

test('#1372 6f a call looks a data table up by the digits the caller entered', async (t) => {
  const f = await fixture(t, { agent: true });
  const edge = (nodeId: string, portId: string, target: string) => ({
    edgeId: `${nodeId}_${portId}`,
    source: { nodeId, portId },
    target: { nodeId: target },
  });
  const tableId = randomUUID();
  await f.owner.flowDataTable.create({
    data: {
      tenantId: f.tenantId,
      id: tableId,
      name: 'Accounts',
      columns: [{ key: 'vip', type: 'boolean' }],
      rows: [['471', true]],
      rowCount: 1,
      createdByUserId: f.actor,
      updatedByUserId: f.actor,
    },
  });
  const main = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [
      { key: 'account', type: 'string' },
      { key: 'vip', type: 'boolean', defaultValue: false },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'DIGITS',
          audio: { th: [f.clips.ask] },
          assign: 'account',
          minDigits: 2,
          maxDigits: 4,
          terminator: '#',
          interDigitSec: 3,
          timeoutSec: 8,
          maxAttempts: 2,
        },
      },
      {
        nodeId: 'find',
        type: 'LOOKUP',
        config: { tableId, key: { var: 'account' }, assign: [{ column: 'vip', var: 'vip' }] },
      },
      { nodeId: 'known', type: 'END', config: { audio: { th: [f.clips.bye] } } },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [f.clips.nobody] } } },
    ],
    edges: [
      edge('start', 'next', 'ask'),
      edge('ask', 'done', 'find'),
      edge('ask', 'noMatch', 'sorry'),
      edge('ask', 'timeout', 'sorry'),
      edge('find', 'found', 'known'),
      edge('find', 'notFound', 'sorry'),
    ],
    settings: { fallbackNodeId: 'sorry' },
  };
  const compiled = compileFlow(main);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  await f.owner.$executeRaw`UPDATE flow_versions SET document=${JSON.stringify(main)}::jsonb,
    compiled=${JSON.stringify((compiled as { compiled: object }).compiled)}::jsonb
    WHERE tenant_id=${f.tenantId}::uuid`;
  await f.created();
  for (const key of ['4', '7', '1', '#']) await f.press(key);
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.bye]);
  const run = (await f.state()).run!.state as { vars: Record<string, unknown> };
  assert.equal(run.vars.vip, true);
});

/** #1372 6g the tenant's flow becomes: a survey, then a clip for each of its exits */
async function useSurveyFlow(f: Awaited<ReturnType<typeof fixture>>) {
  const edge = (nodeId: string, portId: string, target: string) => ({
    edgeId: `${nodeId}_${portId}`,
    source: { nodeId, portId },
    target: { nodeId: target },
  });
  const main = {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [{ key: 'score', type: 'number' }],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'SURVEY',
        config: {
          kind: 'CSAT',
          audio: { th: [f.clips.ask] },
          timeoutSec: 8,
          maxAttempts: 2,
          assign: 'score',
          samplePercent: 100,
          suppressDays: 30,
        },
      },
      { nodeId: 'thanks', type: 'END', config: { audio: { th: [f.clips.bye] } } },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [f.clips.nobody] } } },
    ],
    edges: [
      edge('start', 'next', 'ask'),
      edge('ask', 'answered', 'thanks'),
      edge('ask', 'noAnswer', 'sorry'),
      edge('ask', 'skipped', 'sorry'),
    ],
    settings: { fallbackNodeId: 'sorry' },
  };
  const compiled = compileFlow(main);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  await f.owner.$executeRaw`UPDATE flow_versions SET document=${JSON.stringify(main)}::jsonb,
    compiled=${JSON.stringify((compiled as { compiled: object }).compiled)}::jsonb
    WHERE tenant_id=${f.tenantId}::uuid`;
}

test('#1372 6g a call answers a survey with a key and the score is kept for the team', async (t) => {
  const f = await fixture(t, { agent: true });
  await useSurveyFlow(f);
  await f.created();
  await f.press('5');
  assert.deepEqual(clipsOf(f.line.at(-1)), [f.clips.bye]);
  const run = (await f.state()).run!.state as { vars: Record<string, unknown> };
  assert.equal(run.vars.score, 5);
  const rows = await f.owner.flowSurveyResponse.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.channel, 'VOICE');
  assert.equal(rows[0]!.score, 5);
  assert.equal(rows[0]!.scoreNormalized, 100);
});

test('#1372 6g a caller who hangs up while asked is kept as not answered', async (t) => {
  const f = await fixture(t, { agent: true });
  await useSurveyFlow(f);
  await f.created();
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  const rows = await f.owner.flowSurveyResponse.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.score, null);
  assert.equal(rows[0]!.channel, 'VOICE');
});
