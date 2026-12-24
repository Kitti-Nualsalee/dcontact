/** #1365: a voice flow hands its call to an outside voice bot, against a real database and a recorded line. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Prisma, PrismaClient } from '@d-contact/db';
import { compileFlow, type FlowDocumentV1 } from '@d-contact/flow-engine';
import type { ManagedVoiceFlow, ManagedVoiceFlowPort } from './managed-voice-flow.js';
import { ManagedVoiceRuntime } from './managed-voice-runtime.js';
import type { ManagedVoiceDirectPort } from './managed-voice-contracts.js';

const applicationUrl =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';
const client = () => new PrismaClient({ datasources: { db: { url: applicationUrl } } });
const NODE = 'fs-bot-test';

type Line =
  | { do: 'answer' | 'stop' }
  | { do: 'play'; token: string }
  | { do: 'wait'; clips: readonly string[] }
  | { do: 'dial'; legUuid: string; sessionId: string; number: string; ringSec: number }
  | { do: 'bridge'; legUuid: string }
  | { do: 'hangup'; legUuid: string }
  | { do: 'check'; legUuid: string };

/** greet nothing: the bot takes the call at once; it resolves (end), hands over (queue) or fails (end) */
function botDocument(participantId: string, queueId: string): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [
      { key: 'intent', type: 'string' },
      { key: 'caller', type: 'string' },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'note',
        type: 'SETVAR',
        config: { assignments: [{ var: 'caller', value: { value: 'call me on 0812345678' } }] },
      },
      {
        nodeId: 'bot',
        type: 'BOT',
        config: {
          participantId,
          inputs: [{ name: 'callerNote', var: 'caller' }],
          outputs: [{ name: 'intent', var: 'intent' }],
          turnTimeoutSec: 10,
          sessionTimeoutSec: 300,
        },
      },
      {
        nodeId: 'q',
        type: 'QUEUE',
        config: { queue: { value: queueId }, waiting: { maxWaitSec: 120 } },
      },
      { nodeId: 'done', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e0', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'note' } },
      { edgeId: 'e1', source: { nodeId: 'note', portId: 'next' }, target: { nodeId: 'bot' } },
      { edgeId: 'e2', source: { nodeId: 'bot', portId: 'resolved' }, target: { nodeId: 'done' } },
      { edgeId: 'e3', source: { nodeId: 'bot', portId: 'handoff' }, target: { nodeId: 'q' } },
      { edgeId: 'e4', source: { nodeId: 'bot', portId: 'failed' }, target: { nodeId: 'done' } },
      { edgeId: 'e5', source: { nodeId: 'bot', portId: 'timeout' }, target: { nodeId: 'done' } },
      { edgeId: 'e6', source: { nodeId: 'q', portId: 'failed' }, target: { nodeId: 'done' } },
    ],
    settings: { fallbackNodeId: 'done' },
  } as unknown as FlowDocumentV1;
}

async function fixture(
  t: test.TestContext,
  options: { kind?: string; dial?: 'DIALING' | 'UNAVAILABLE' } = {},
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
      name: 'Voice bot test',
      slug: `voice-bot-${tenantId}`,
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
      role: 'ADMIN',
      displayName: 'Admin',
      email: `${actor}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  const connectionId = randomUUID();
  await owner.flowConnection.create({
    data: {
      tenantId,
      id: connectionId,
      name: 'Bot endpoint',
      baseUrl: 'https://bot.test/',
      timeoutMs: 5000,
    },
  });
  const participantId = randomUUID();
  const voice = (options.kind ?? 'VOICE_SIP') === 'VOICE_SIP';
  await owner.automationParticipant.create({
    data: {
      tenantId,
      id: participantId,
      name: 'Voice bot',
      kind: options.kind ?? 'VOICE_SIP',
      connectionId,
      ...(voice ? { dialNumber: '0820000001' } : {}),
    },
  });
  const document = botDocument(participantId, flowQueueId);
  const compiled = compileFlow(document);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const by = { createdByUserId: actor, updatedByUserId: actor };
  await owner.flow.create({ data: { tenantId, id: flowId, name: 'Bot', family: 'VOICE', ...by } });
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
  const alive = { value: true };
  const flowPort: ManagedVoiceFlowPort = {
    answer: async () => {
      line.push({ do: 'answer' });
      return 'DONE';
    },
    play: async (_call, { token }) => {
      line.push({ do: 'play', token });
      return 'PLAYING';
    },
    wait: async (_call, clips) => {
      line.push({ do: 'wait', clips });
      return 'PLAYING';
    },
    stop: async () => void line.push({ do: 'stop' }),
    exists: async () => true,
    prepare: () => undefined,
    dialBot: async (_call, bot) => {
      line.push({ do: 'dial', ...bot });
      return options.dial ?? 'DIALING';
    },
    bridgeBot: async (_call, legUuid) => {
      line.push({ do: 'bridge', legUuid });
      return true;
    },
    hangupBot: async (_call, legUuid) => void line.push({ do: 'hangup', legUuid }),
    botAlive: async (_call, legUuid) => {
      line.push({ do: 'check', legUuid });
      return alive.value;
    },
  };
  const directPort: ManagedVoiceDirectPort = {
    readback: async () => ({ callerExists: true, blegExists: true }),
    execute: async () => ({ confirmed: true }),
  };
  const errors: string[] = [];
  const runtime = new ManagedVoiceRuntime(application, directPort, dispatch, flowPort, (message) =>
    errors.push(message),
  );
  const callUuid = randomUUID();
  const call = { tenantId, telephonyNodeId: NODE, callUuid };
  const interaction = () =>
    owner.interaction.findFirstOrThrow({ where: { tenantId, externalId: callUuid } });
  const session = () => owner.automationSession.findFirst({ where: { tenantId } });
  const requests = () =>
    owner.flowOutboundRequest.findMany({ where: { tenantId }, orderBy: { turn: 'asc' } });
  const due = async () => {
    await owner.$executeRaw`UPDATE flow_runs SET wake_at=now()-interval '1 second'
      WHERE tenant_id=${tenantId}::uuid AND wake_at IS NOT NULL`;
    await runtime.tick(tenantId, NODE);
  };
  /** what the API does when the bot's answer comes: keeps it on the session and wakes the run */
  const answer = async (value: object) => {
    const run = await owner.flowRun.findFirstOrThrow({ where: { tenantId } });
    const token = (run.state as { wait: { token: string } }).wait.token;
    await owner.$executeRaw`UPDATE automation_sessions SET voice_answer=${JSON.stringify({ ...value, token })}::jsonb
      WHERE tenant_id=${tenantId}::uuid AND status='OPEN'`;
    await due();
  };
  const reply = (status: string, extra: object = {}) =>
    answer({
      type: 'participant.reply',
      reply: { sessionId: 's', turn: 1, status, messages: [], ...extra },
    });
  /** the bot took the request (HTTP 202) and the host dials it */
  const took = async () => {
    await owner.$executeRaw`UPDATE flow_outbound_requests SET status='AWAITING_CALLBACK' WHERE tenant_id=${tenantId}::uuid AND turn=1`;
    await due();
    const dialed = line.find((item) => item.do === 'dial');
    assert.ok(dialed && dialed.do === 'dial', 'the bot is dialled');
    return dialed;
  };
  return {
    owner,
    tenantId,
    flowQueueId,
    alive,
    participantId,
    line,
    errors,
    runtime,
    call,
    interaction,
    session,
    requests,
    due,
    answer,
    reply,
    took,
    created: () =>
      runtime.handle({ ...call, type: 'call.created', destination: '2000', caller: '0812345678' }),
    leg: (legUuid: string, state: 'answered' | 'ended') =>
      runtime.handleFlowEvent({ ...call, type: 'bot.leg', legUuid, state }),
  };
}

test('a voice bot gets its start through the outbox; the call rings while it is reached', async (t) => {
  const f = await fixture(t);
  await f.created();
  const session = await f.session();
  assert.equal(session?.status, 'OPEN');
  const [start] = await f.requests();
  const payload = start?.payload as Record<string, unknown>;
  assert.equal(payload.channel, 'VOICE');
  assert.equal(payload.event, 'start');
  assert.equal(payload.replyUrl, undefined, 'the API worker adds it');
  assert.deepEqual(
    payload.inputs,
    { callerNote: 'call me on [PHONE]' },
    'personal data is redacted',
  );
  assert.deepEqual(f.line.at(-1), { do: 'wait', clips: [] });
  assert.equal(
    f.line.some((item) => item.do === 'dial'),
    false,
    'nothing is dialled before the bot took it',
  );
  await f.due();
  assert.equal(
    f.line.some((item) => item.do === 'dial'),
    false,
  );
  assert.equal((await f.interaction()).state, 'QUEUED');
});

test('a bot that took the request is dialled once at its number, then resolves and the flow ends the call', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  assert.equal(dialed.number, '0820000001');
  assert.equal(dialed.sessionId, (await f.session())!.id);
  assert.equal(dialed.ringSec, 10);
  await f.due();
  assert.equal(f.line.filter((item) => item.do === 'dial').length, 1, 'dialled once');
  await f.leg(dialed.legUuid, 'answered');
  assert.ok((await f.session())?.voiceAnsweredAt);
  assert.deepEqual(
    f.line.at(-1),
    { do: 'bridge', legUuid: dialed.legUuid },
    'the caller talks to the bot',
  );
  await f.leg(dialed.legUuid, 'answered');
  assert.equal(f.line.filter((item) => item.do === 'bridge').length, 1, 'joined once');
  await f.reply('resolved', { outputs: { intent: 'balance' } });
  assert.deepEqual(
    f.line.find((item) => item.do === 'hangup'),
    { do: 'hangup', legUuid: dialed.legUuid },
  );
  const interaction = await f.interaction();
  assert.equal(interaction.state, 'COMPLETED');
  const run = await f.owner.flowRun.findFirstOrThrow({ where: { tenantId: f.tenantId } });
  assert.equal((run.state as { vars: { intent: string } }).vars.intent, 'balance');
  const session = await f.session();
  assert.equal(session?.status, 'RESOLVED');
  assert.equal(session?.voiceAnswer, null);
  // the leg's own end after the hang-up changes nothing
  await f.leg(dialed.legUuid, 'ended');
  assert.equal((await f.interaction()).state, 'COMPLETED');
});

test('a bot that hands over sends the call to the queue with its reason', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.reply('handoff', { handoff: { reason: 'wants a person', summary: 'asked twice' } });
  const interaction = await f.interaction();
  assert.equal(interaction.queueId, f.flowQueueId);
  const session = await f.session();
  assert.equal(session?.status, 'HANDOFF');
  assert.equal(session?.handoffReason, 'wants a person');
  assert.ok(f.line.some((item) => item.do === 'hangup' && item.legUuid === dialed.legUuid));
});

test('a bot that hangs up without a report takes failed', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.leg(dialed.legUuid, 'answered');
  await f.leg(dialed.legUuid, 'ended');
  const woken = await f.owner.flowRun.findFirstOrThrow({ where: { tenantId: f.tenantId } });
  assert.ok(
    woken.wakeAt && woken.wakeAt.getTime() <= Date.now() + 1_000,
    'woken to look for the report',
  );
  await f.due();
  assert.equal((await f.session())?.status, 'OPEN', 'the report may still be on its way');
  await f.owner
    .$executeRaw`UPDATE automation_sessions SET voice_ended_at=now()-interval '5 seconds' WHERE tenant_id=${f.tenantId}::uuid`;
  await f.due();
  assert.equal((await f.session())?.status, 'FAILED');
  assert.equal((await f.interaction()).state, 'COMPLETED');
  // a leg the session does not know changes nothing
  await f.leg(randomUUID(), 'ended');
});

test('a bot that reports and hangs up at once: the hang-up may come first, the report still counts', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.leg(dialed.legUuid, 'answered');
  await f.leg(dialed.legUuid, 'ended');
  await f.reply('resolved', { outputs: { intent: 'late' } });
  assert.equal((await f.session())?.status, 'RESOLVED');
});

test('a voice bot that answers continue has no turn to go on to: failed', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.leg(dialed.legUuid, 'answered');
  await f.reply('continue');
  assert.equal((await f.session())?.status, 'FAILED');
  assert.ok(f.line.some((item) => item.do === 'hangup' && item.legUuid === dialed.legUuid));
});

test('a ringing bot is looked at every second without anyone forcing the run', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.took();
  const run = await f.owner.flowRun.findFirstOrThrow({ where: { tenantId: f.tenantId } });
  assert.ok(
    run.wakeAt && run.wakeAt.getTime() <= Date.now() + 2_000,
    'not at the end of the session',
  );
});

test('a bot switched off after it took the request is not called', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.owner.automationParticipant.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: f.participantId } },
    data: { enabled: false },
  });
  await f.owner
    .$executeRaw`UPDATE flow_outbound_requests SET status='AWAITING_CALLBACK' WHERE tenant_id=${f.tenantId}::uuid AND turn=1`;
  await f.due();
  assert.equal(
    f.line.some((item) => item.do === 'dial'),
    false,
  );
  assert.equal((await f.session())?.status, 'FAILED');
});

test('a bot that never takes the request is late: timeout, and it is told the session ended', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.owner
    .$executeRaw`UPDATE automation_sessions SET started_at=now()-interval '11 seconds' WHERE tenant_id=${f.tenantId}::uuid`;
  await f.due();
  assert.equal((await f.session())?.status, 'TIMEOUT');
  const requests = await f.requests();
  assert.deepEqual(
    requests.map((row) => (row.payload as { event: string } | null)?.event),
    ['start', 'end'],
  );
  assert.equal(
    f.line.some((item) => item.do === 'dial'),
    false,
  );
});

test('a caller who hangs up on the bot abandons the call and the bot is told', async (t) => {
  const f = await fixture(t);
  await f.created();
  await f.took();
  await f.runtime.handle({ ...f.call, type: 'call.hangup' });
  assert.equal((await f.interaction()).state, 'ABANDONED');
  const end = (await f.requests()).find(
    (row) => (row.payload as { event: string }).event === 'end',
  );
  assert.equal((end?.payload as { reason: string }).reason, 'CUSTOMER_LEFT');
});

test('a bot that cannot be called, or is not a voice bot, takes failed without a session talking', async (t) => {
  const unreachable = await fixture(t, { dial: 'UNAVAILABLE' });
  await unreachable.created();
  await unreachable.took();
  assert.equal((await unreachable.session())?.status, 'FAILED');
  assert.equal((await unreachable.interaction()).state, 'COMPLETED');

  const chatBot = await fixture(t, { kind: 'EXTERNAL_HTTP' });
  await chatBot.created();
  assert.equal(await chatBot.session(), null);
  assert.equal((await chatBot.requests()).length, 0);
  assert.equal((await chatBot.interaction()).state, 'COMPLETED');
});

test('a dialled bot that never answers is unreachable after its ring time; its leg is hung up', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.due();
  assert.equal((await f.session())?.status, 'OPEN', 'still ringing');
  await f.owner
    .$executeRaw`UPDATE automation_sessions SET voice_dialed_at=now()-interval '16 seconds' WHERE tenant_id=${f.tenantId}::uuid`;
  await f.due();
  assert.equal((await f.session())?.status, 'FAILED');
  assert.ok(f.line.some((item) => item.do === 'hangup' && item.legUuid === dialed.legUuid));
  // the leg answers late: it is hung up, not joined
  const before = f.line.filter((item) => item.do === 'hangup').length;
  await f.leg(dialed.legUuid, 'answered');
  assert.equal(
    f.line.some((item) => item.do === 'bridge'),
    false,
  );
  assert.equal(f.line.filter((item) => item.do === 'hangup').length, before + 1);
});

test('a restriction on the whole tenant keeps the call from the bot, though the caller is not known', async (t) => {
  const f = await fixture(t);
  const restriction = (type: string, extra: Record<string, unknown> = {}) =>
    f.owner.cgRestriction.create({
      data: {
        tenantId: f.tenantId,
        contactId: null,
        type,
        scope: 'TENANT',
        reasonCode: 'TEST',
        source: 'TEST',
        createdBy: 'test',
        startsAt: new Date(Date.now() - 60_000),
        ...extra,
      } as never,
    });
  // set beside it: outbound do-not-call and a LINE-only restriction, which alone would not count (flow-bots API test)
  await restriction('DNC');
  await restriction('REGULATORY', { channel: 'LINE' });
  await restriction('INBOUND_SAFETY');
  await f.created();
  assert.equal(await f.session(), null, 'no session talks');
  assert.equal((await f.requests()).length, 0, 'nothing is sent to the bot');
  assert.equal(
    f.line.some((item) => item.do === 'dial'),
    false,
  );
  const run = await f.owner.flowRun.findFirstOrThrow({ where: { tenantId: f.tenantId } });
  const trace = (run.state as { trace: { note?: string }[] }).trace;
  assert.ok(trace.some((entry) => entry.note === 'participant-error:RESTRICTED'));
});

test('while the caller talks to the bot its leg is checked; a leg whose end was missed counts as a hang-up', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.leg(dialed.legUuid, 'answered');
  await f.due();
  assert.deepEqual(f.line.at(-1), { do: 'check', legUuid: dialed.legUuid });
  const run = await f.owner.flowRun.findFirstOrThrow({ where: { tenantId: f.tenantId } });
  const wait = run.wakeAt!.getTime() - Date.now();
  assert.ok(wait > 3_000 && wait <= 5_500, `looked at again in about five seconds (${wait} ms)`);
  // the leg went while the telephony node did not hear it end
  f.alive.value = false;
  await f.due();
  assert.ok((await f.session())?.voiceEndedAt, 'the missed end is noted');
  await f.owner
    .$executeRaw`UPDATE automation_sessions SET voice_ended_at=voice_ended_at-interval '10 seconds'
    WHERE tenant_id=${f.tenantId}::uuid`;
  await f.due();
  assert.equal((await f.session())?.status, 'FAILED');
});

test('a run released to the queue while the caller is on the bot hangs the bot up and tells it', async (t) => {
  const f = await fixture(t);
  await f.created();
  const dialed = await f.took();
  await f.leg(dialed.legUuid, 'answered');
  const interactionId = (await f.interaction()).id;
  const flow = (f.runtime as unknown as { flow: ManagedVoiceFlow }).flow;
  const released = await f.owner.$transaction((tx) =>
    flow.release(tx, f.tenantId, interactionId, new Date(), 'STEP_FAILED'),
  );
  assert.equal(released.routed, true);
  assert.deepEqual(released.actions, [{ type: 'bot.hangup', legUuid: dialed.legUuid }]);
  assert.equal((await f.session())?.status, 'ENDED');
  const end = (await f.requests()).at(-1)!;
  assert.equal(end.turn, 2);
  assert.deepEqual(
    [(end.payload as { event: string }).event, (end.payload as { reason: string }).reason],
    ['end', 'FLOW_STOPPED'],
  );
});
