/**
 * #1331 Flow round 4 on a real database: bots (a SIMULATOR answered in the API, an outside bot reached
 * through the outbox worker), the API node, quota, redaction, the registry and tenant isolation.
 */
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { sampleSimulatorScript, type FlowDocumentV1 } from '@d-contact/flow-engine';
import { AccountSecretBox } from './account-identity.js';
import { FlowAuthoring } from './flow-authoring.js';
import { FlowAutomation } from './flow-automation.js';
import { createChatFlowHost } from './flow-chat-wiring.js';
import { releaseFlowRun } from './flow-chat-host.js';
import { withTenantDatabaseTransaction } from '@d-contact/db';
import { FlowError } from './flow-errors.js';
import { FlowOutboundWorker } from './flow-outbound-worker.js';
import { FlowCallbacks, flowReplyUrl } from './flow-callbacks.js';
import { signature } from './flow-outbound-http.js';
import { deliverFlowAnswerTo } from './flow-voice-answers.js';

const CALLBACK_BASE = 'https://api.test/';
import { WebchatHub } from './webchat-hub.js';
import { WebchatService } from './webchat-service.js';
import { saveWebchatWidget } from './webchat-widget.js';

const owner = new PrismaClient();
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});
const box = new AccountSecretBox(randomBytes(32).toString('base64'));

/** a stand-in for an outside bot or endpoint; `answer` decides each reply */
interface Received {
  path: string;
  body: string;
  headers: IncomingMessage['headers'];
}
let answer: (request: Received) => { status: number; body: unknown; delayMs?: number } = () => ({
  status: 500,
  body: {},
});
const received: Received[] = [];
const server: Server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const entry = {
      path: request.url ?? '',
      body: Buffer.concat(chunks).toString('utf8'),
      headers: request.headers,
    };
    received.push(entry);
    const reply = answer(entry);
    const write = () => {
      if (response.destroyed) return;
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body));
    };
    if (reply.delayMs) setTimeout(write, reply.delayMs).unref();
    else write();
  });
});
const listening = new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = async () => {
  await listening;
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/bot`;
};

after(async () => {
  server.close();
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

async function user(
  tenantId: string,
  teamId: string | null,
  role: 'AGENT' | 'ADMIN' | 'SUPERVISOR',
) {
  const id = randomUUID();
  await owner.user.create({
    data: {
      id,
      tenantId,
      teamId,
      role,
      displayName: `${role} ${id.slice(0, 4)}`,
      email: `${id}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  if (role === 'AGENT')
    await owner.agentStateLog.create({ data: { tenantId, userId: id, state: 'AVAILABLE' } });
  return { tenantId, userId: id };
}

function botDocument(participantId: string, queueId: string): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'intent', type: 'string', label: 'Intent', showToAgent: true, reportable: true },
      { key: 'phone', type: 'string', defaultValue: '0812345678' },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'bot',
        type: 'BOT',
        config: {
          participantId,
          inputs: [{ name: 'phone', var: 'phone' }],
          outputs: [{ name: 'intent', var: 'intent' }],
          turnTimeoutSec: 20,
          idleTimeoutSec: 300,
          sessionTimeoutSec: 900,
          maxTurns: 5,
        },
      },
      { nodeId: 'done', type: 'END', config: { text: { en: 'Bye', th: 'Bye' } } },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: queueId } } },
      { nodeId: 'closed', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'bot' } },
      { edgeId: 'e2', source: { nodeId: 'bot', portId: 'resolved' }, target: { nodeId: 'done' } },
      { edgeId: 'e3', source: { nodeId: 'bot', portId: 'handoff' }, target: { nodeId: 'q' } },
      { edgeId: 'e4', source: { nodeId: 'bot', portId: 'failed' }, target: { nodeId: 'q' } },
      { edgeId: 'e5', source: { nodeId: 'bot', portId: 'timeout' }, target: { nodeId: 'q' } },
      { edgeId: 'e6', source: { nodeId: 'q', portId: 'failed' }, target: { nodeId: 'closed' } },
    ],
    settings: { fallbackNodeId: 'q' },
  };
}

function apiDocument(connectionId: string, queueId: string): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'order', type: 'string', defaultValue: 'A 1' },
      { key: 'status', type: 'string', label: 'Status', showToAgent: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'call',
        type: 'API',
        config: {
          connectionId,
          method: 'POST',
          path: '/orders/{{vars.order}}',
          body: [{ name: 'order', var: 'order' }],
          timeoutMs: 2000,
          retries: 1,
          results: [{ path: 'data.status', var: 'status' }],
        },
      },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: queueId } } },
      { nodeId: 'closed', type: 'END', config: { text: { en: 'Failed', th: 'Failed' } } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'call' } },
      { edgeId: 'e2', source: { nodeId: 'call', portId: 'success' }, target: { nodeId: 'q' } },
      { edgeId: 'e3', source: { nodeId: 'call', portId: 'failed' }, target: { nodeId: 'closed' } },
      { edgeId: 'e4', source: { nodeId: 'q', portId: 'failed' }, target: { nodeId: 'closed' } },
    ],
    settings: { fallbackNodeId: 'q' },
  };
}

async function tenant() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Bot Shop',
      slug: `bots-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Chat' } });
  await owner.queue.create({
    data: { id: queueId, tenantId, teamId, name: 'Support', channels: ['WEBCHAT'] },
  });
  const admin = await user(tenantId, null, 'ADMIN');
  const supervisor = await user(tenantId, teamId, 'SUPERVISOR');
  const agent = await user(tenantId, teamId, 'AGENT');
  const automation = new FlowAutomation(application, box, { allowPrivate: true });
  return { tenantId, teamId, queueId, admin, supervisor, agent, automation };
}

/** a widget bound to a flow; the worker delivers answers through the same service */
const widgets = new Map<string, string>();

async function chat(t: Awaited<ReturnType<typeof tenant>>, document: FlowDocumentV1) {
  const reused = widgets.get(t.tenantId);
  if (reused) return visit(t, reused, null);
  const saved = await saveWebchatWidget(
    application,
    t.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: t.queueId,
      allowedOrigins: ['https://shop.test/'],
      greetingTh: 'hello th',
      greetingEn: 'hello en',
      maxChatsPerAgent: 2,
      idleTimeoutSec: 600,
    },
    'test',
  );
  const widgetId = saved.widget.id!;
  widgets.set(t.tenantId, widgetId);
  const authoring = new FlowAuthoring(application);
  const flow = await authoring.create(t.admin, { name: 'Bot', family: 'CHAT', document });
  await authoring.publish(t.admin, flow.id, {});
  await authoring.bindEntry(t.admin, 'WEBCHAT_WIDGET', widgetId, {
    flowId: flow.id,
    expectedRevision: 1,
  });
  return visit(t, widgetId, authoring);
}

/** a new visitor on the widget */
async function visit(
  t: Awaited<ReturnType<typeof tenant>>,
  widgetId: string,
  authoring: FlowAuthoring | null,
) {
  const kicked: string[] = [];
  let now = new Date();
  const clock = () => now;
  const service = new WebchatService(application, new WebchatHub(), {
    now: clock,
    flows: createChatFlowHost(clock, (tenantId) => kicked.push(tenantId), CALLBACK_BASE),
  });
  const callbacks = new FlowCallbacks(
    application,
    box,
    (tenantId, interactionId, event, claim) =>
      service.deliverFlowAnswer(tenantId, interactionId, event, claim),
    { callbackBaseUrl: CALLBACK_BASE, now: clock },
  );
  const worker = new FlowOutboundWorker(
    application,
    box,
    (tenantId, interactionId, event, claim) =>
      service.deliverFlowAnswer(tenantId, interactionId, event, claim),
    { allowPrivate: true, retryDelayMs: 1, now: clock },
  );
  const session = await service.startSession(t.tenantId, widgetId, {
    origin: 'https://shop.test',
    locale: 'en',
  });
  const interaction = () =>
    owner.interaction.findFirstOrThrow({
      where: {
        tenantId: t.tenantId,
        metadata: { path: ['webchat', 'sessionId'], equals: session.sessionId },
      },
    });
  return {
    service,
    kicked,
    callbacks,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    authoring: authoring ?? new FlowAuthoring(application),
    send: async (text: string) => {
      await service.visitorSend(t.tenantId, session.sessionId, session.token, {
        clientMessageId: randomUUID(),
        text,
      });
      await service.settled();
    },
    /** one worker round, as the background loop would run it */
    work: () => worker.run(t.tenantId),
    state: () => service.sessionState(t.tenantId, session.sessionId, session.token),
    interaction,
    run: async () =>
      owner.flowRun.findFirstOrThrow({
        where: { tenantId: t.tenantId, interactionId: (await interaction()).id },
      }),
  };
}

test('a simulator bot talks in the chat and hands the customer to a queue with its summary', async () => {
  const t = await tenant();
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Practice bot',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
  });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  let state = await c.state();
  assert.equal(state.status, 'BOT');
  const greeting = state.messages.filter((m) => m.bot).map((m) => m.text);
  assert.ok(greeting.includes('Hi, I am the assistant. What can I help with?'), greeting.join('|'));

  await c.send('I want a person please');
  state = await c.state();
  assert.equal(state.status, 'WAITING');
  assert.ok(state.messages.some((m) => m.bot && m.text === 'Connecting you to our team.'));
  const handed = await c.interaction();
  assert.equal(handed.queueId, t.queueId);
  const flow = (handed.metadata as { flow: { attached: Record<string, unknown> } }).flow;
  assert.deepEqual(flow.attached.handoff, {
    reason: 'simulator',
    summary: 'Customer asked for a person.',
  });
  assert.deepEqual(flow.attached.variables, [{ key: 'intent', label: 'Intent', value: 'agent' }]);

  // the bot's lines are BOT messages; the session ended with the exit the node took
  const bots = await owner.message.count({
    where: { tenantId: t.tenantId, interactionId: handed.id, senderType: 'BOT' },
  });
  assert.ok(bots >= 2);
  const session = await owner.automationSession.findFirstOrThrow({
    where: { tenantId: t.tenantId, runId: (await c.run()).id },
  });
  assert.equal(session.status, 'HANDOFF');
  assert.ok(session.endedAt);
  assert.equal(c.kicked.length, 0, 'a simulator writes nothing to the outbox');
  // the Agent who takes the chat sees what the bot said when it handed over
  await c.service.tick(t.tenantId);
  const [offered] = (await c.service.agentChats(t.agent)).chats;
  assert.deepEqual(offered?.flowHandoff, {
    reason: 'simulator',
    summary: 'Customer asked for a person.',
  });
  assert.equal((await t.automation.list(t.supervisor)).participants[0]!.sessionsThisMonth, 1);
});

test('an outside bot is called by the worker, signed, with personal data masked', async () => {
  const t = await tenant();
  const { connection, secret } = await t.automation.createConnection(t.admin, {
    name: 'Bot endpoint',
    baseUrl: await baseUrl(),
  });
  assert.match(secret, /^dcs_/);
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Outside bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
    redact: ['PHONE', 'EMAIL'],
  });
  received.length = 0;
  answer = ({ body }) => {
    const request = JSON.parse(body) as { sessionId: string; turn: number; event: string };
    if (request.event === 'end') return { status: 204, body: {} };
    return request.turn === 1
      ? {
          status: 200,
          body: {
            protocol: 'dc.participant.v1',
            sessionId: request.sessionId,
            turn: 1,
            status: 'continue',
            messages: [{ type: 'text', text: 'Hello from outside' }],
          },
        }
      : {
          status: 200,
          body: {
            protocol: 'dc.participant.v1',
            sessionId: request.sessionId,
            turn: request.turn,
            status: 'handoff',
            messages: [{ type: 'text', text: 'A person will help' }],
            outputs: { intent: 'billing' },
            handoff: { reason: 'billing', summary: 'Asked about a bill' },
          },
        };
  };
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  assert.equal(c.kicked.length, 1, 'the request waits in the outbox for the worker');
  assert.equal((await c.state()).messages.filter((m) => m.bot).length, 0);
  await c.work();
  const first = received.at(-1)!;
  const start = JSON.parse(first.body) as Record<string, unknown>;
  assert.equal(start.event, 'start');
  assert.deepEqual(start.inputs, { phone: '[PHONE]' });
  const [stamp, mac] = String(first.headers['x-dcontact-signature']).split(',');
  const expected = createHmac('sha256', secret)
    .update(`${stamp!.slice(2)}.POST.${first.path}.${first.body}`)
    .digest('hex');
  assert.equal(mac, `v1=${expected}`);
  assert.ok((await c.state()).messages.some((m) => m.bot && m.text === 'Hello from outside'));

  await c.send('my mail is ann@example.com, my bill is wrong');
  await c.work();
  const second = JSON.parse(received.at(-1)!.body) as { message: { text: string } };
  assert.equal(second.message.text, 'my mail is [EMAIL], my bill is wrong');
  const state = await c.state();
  assert.equal(state.status, 'WAITING');
  assert.ok(state.messages.some((m) => m.bot && m.text === 'A person will help'));
  const flow = ((await c.interaction()).metadata as { flow: { attached: Record<string, unknown> } })
    .flow;
  assert.deepEqual(flow.attached.handoff, { reason: 'billing', summary: 'Asked about a bill' });

  // done rows keep no customer text
  const rows = await owner.flowOutboundRequest.findMany({ where: { tenantId: t.tenantId } });
  assert.ok(rows.length >= 2);
  for (const row of rows.filter((r) => r.status === 'DONE')) assert.equal(row.payload, null);
  const session = await owner.automationSession.findFirstOrThrow({
    where: { tenantId: t.tenantId },
  });
  assert.equal(session.status, 'HANDOFF');
  assert.equal(session.handoffReason, 'billing');
});

test('an outside bot that answers nonsense or is down sends the chat down failed', async () => {
  const t = await tenant();
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Broken',
    baseUrl: await baseUrl(),
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Broken bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  answer = ({ body }) => {
    const { sessionId } = JSON.parse(body) as { sessionId: string };
    return {
      status: 200,
      body: { protocol: 'dc.participant.v1', sessionId, turn: 1, status: 'x' },
    };
  };
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  await c.work();
  assert.equal((await c.state()).status, 'WAITING');
  const run = await c.run();
  assert.ok((run.state as { trace: { port?: string }[] }).trace.some((e) => e.port === 'failed'));
  const request = await owner.flowOutboundRequest.findFirstOrThrow({
    where: { tenantId: t.tenantId, kind: 'PARTICIPANT', turn: 1 },
  });
  assert.equal(request.status, 'FAILED');
  assert.equal(request.result, 'STATUS_INVALID');
  assert.equal(request.payload, null);
});

test('an outside bot that does not answer before its endpoint times out sends the chat down timeout', async () => {
  const t = await tenant();
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Silent',
    baseUrl: await baseUrl(),
    timeoutMs: 300,
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Silent bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  answer = () => ({ status: 200, body: {}, delayMs: 2_000 });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  await c.work();
  assert.equal((await c.state()).status, 'WAITING');
  const trace = ((await c.run()).state as { trace: { port?: string; note?: string }[] }).trace;
  assert.ok(trace.some((e) => e.note === 'participant-timeout'));
  assert.ok(trace.some((e) => e.port === 'timeout'));
  assert.ok(!trace.some((e) => e.port === 'failed'));
  const request = await owner.flowOutboundRequest.findFirstOrThrow({
    where: { tenantId: t.tenantId, kind: 'PARTICIPANT', turn: 1 },
  });
  assert.equal(request.status, 'FAILED');
  assert.equal(request.result, 'TIMEOUT');
});

/** asks first and then hands over to the bot, so a test can link the customer before the bot starts */
function askThenBot(participantId: string, queueId: string): FlowDocumentV1 {
  const document = botDocument(participantId, queueId);
  return {
    ...document,
    variables: [...document.variables, { key: 'topic', type: 'string' }],
    nodes: [
      ...document.nodes,
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'QUICK_REPLY',
          prompt: { en: 'Ready?', th: 'Ready?' },
          options: [{ portId: 'go', label: { en: 'Go', th: 'Go' } }],
          assign: 'topic',
          timeoutSec: 60,
          maxAttempts: 1,
        },
      },
    ],
    edges: [
      { edgeId: 'a1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'ask' } },
      { edgeId: 'a2', source: { nodeId: 'ask', portId: 'go' }, target: { nodeId: 'bot' } },
      { edgeId: 'a3', source: { nodeId: 'ask', portId: 'noMatch' }, target: { nodeId: 'bot' } },
      { edgeId: 'a4', source: { nodeId: 'ask', portId: 'timeout' }, target: { nodeId: 'q' } },
      ...document.edges.filter((edge) => edge.edgeId !== 'e1'),
    ],
  };
}

test('a customer Contact Governance restricts skips the bot and the flow takes failed', async () => {
  const t = await tenant();
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Practice bot',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
  });
  const document = askThenBot(participant.id, t.queueId);
  let first = true;
  /** a visitor linked to a contact (as Customer 360 would) before the bot starts */
  const visitor = async (
    govern: (contactId: string, interactionId: string) => Promise<unknown>,
  ) => {
    const c = first ? await chat(t, document) : await visit(t, widgets.get(t.tenantId)!, null);
    first = false;
    await c.send('hi');
    const contact = await owner.contact.create({ data: { tenantId: t.tenantId } });
    await owner.interaction.update({
      where: { id: (await c.interaction()).id },
      data: { contactId: contact.id },
    });
    await govern(contact.id, (await c.interaction()).id);
    await c.send('Go');
    const run = await c.run();
    const trace = (run.state as { trace: { port?: string; note?: string }[] }).trace;
    const sessions = await owner.automationSession.count({
      where: { tenantId: t.tenantId, runId: run.id },
    });
    return { c, trace, sessions };
  };
  type Kind = 'OBJECTION' | 'DNC' | 'INBOUND_SAFETY' | 'REGULATORY' | 'CONSENT_REVOKED';
  const restriction =
    (
      type: Kind,
      scope: {
        channel?: 'WEBCHAT' | 'LINE';
        purpose?: string;
        expired?: boolean;
        tenantWide?: boolean;
        identity?: boolean;
      } = {},
    ) =>
    async (contactId: string) => {
      const identity = scope.identity
        ? await owner.contactIdentity.create({
            data: { tenantId: t.tenantId, contactId, type: 'PHONE', value: `+66${Date.now()}` },
          })
        : null;
      return owner.cgRestriction.create({
        data: {
          tenantId: t.tenantId,
          contactId: scope.tenantWide ? null : contactId,
          identityId: identity?.id ?? null,
          type,
          channel: scope.channel ?? null,
          purpose: scope.purpose ?? null,
          scope: scope.tenantWide ? 'TENANT' : 'CONTACT',
          reasonCode: 'TEST',
          source: 'TEST',
          createdBy: 'test',
          // the visitor's clock stopped when it arrived: a restriction made after that has not started for it
          startsAt: new Date(Date.now() - 60_000),
          ...(scope.expired ? { expiresAt: new Date(Date.now() - 30_000) } : {}),
        },
      });
    };
  const skipped = (v: Awaited<ReturnType<typeof visitor>>, label: string) => {
    assert.ok(
      v.trace.some((e) => e.note === 'participant-error:RESTRICTED'),
      label,
    );
    assert.equal(v.sessions, 0, label);
  };
  const talked = async (v: Awaited<ReturnType<typeof visitor>>, label: string) => {
    assert.ok(!v.trace.some((e) => e.note === 'participant-error:RESTRICTED'), label);
    assert.equal(v.sessions, 1, label);
    assert.equal((await v.c.state()).status, 'BOT', label);
  };

  // an objection on any channel: nothing reaches the bot
  const objected = await visitor(restriction('OBJECTION'));
  assert.ok(objected.trace.some((e) => e.note === 'participant-error:RESTRICTED'));
  assert.ok(objected.trace.some((e) => e.port === 'failed'));
  assert.equal(objected.sessions, 0);
  assert.equal((await objected.c.state()).status, 'WAITING');
  assert.equal(
    await owner.message.count({
      where: {
        tenantId: t.tenantId,
        interactionId: (await objected.c.interaction()).id,
        senderType: 'BOT',
      },
    }),
    0,
  );

  // service consent withdrawn on this channel
  const withdrawn = await visitor((contactId) =>
    owner.cgConsent.create({
      data: {
        tenantId: t.tenantId,
        contactId,
        purpose: 'SERVICE',
        channel: 'WEBCHAT',
        status: 'REVOKED',
        lawfulBasis: 'CONSENT',
        revokedAt: new Date(),
      },
    }),
  );
  assert.ok(withdrawn.trace.some((e) => e.note === 'participant-error:RESTRICTED'));
  assert.equal(withdrawn.sessions, 0);

  for (const type of ['REGULATORY', 'CONSENT_REVOKED'] as const)
    skipped(await visitor(restriction(type, { channel: 'WEBCHAT', purpose: 'SERVICE' })), type);
  // a customer flagged for inbound safety goes to a person, not a bot
  skipped(await visitor(restriction('INBOUND_SAFETY')), 'INBOUND_SAFETY');

  // outbound do-not-call does not hold back a conversation the customer started (ADR-027 §8)
  await talked(await visitor(restriction('DNC')), 'DNC');
  // nor does a restriction that is over, for another channel or purpose, or on one identity only
  await talked(await visitor(restriction('OBJECTION', { expired: true })), 'expired');
  await talked(await visitor(restriction('OBJECTION', { channel: 'LINE' })), 'LINE only');
  await talked(await visitor(restriction('OBJECTION', { purpose: 'MARKETING' })), 'marketing');
  await talked(await visitor(restriction('OBJECTION', { identity: true })), 'one identity');

  // restricted while the bot talks: the next message is not sent and the flow takes failed
  const during = await visitor(async () => undefined);
  await talked(during, 'before');
  const contactId = (await during.c.interaction()).contactId!;
  await restriction('OBJECTION')(contactId);
  await during.c.send('my number is 0812345678');
  const run = await during.c.run();
  const trace = (run.state as { trace: { port?: string; note?: string }[] }).trace;
  assert.ok(trace.some((e) => e.note === 'participant-error:RESTRICTED'));
  assert.ok(trace.some((e) => e.port === 'failed'));
  assert.equal((await during.c.state()).status, 'WAITING');

  // a LINE-like chat: the work kept no contact, its conversation did, and that contact was merged into
  // another one Contact Governance restricts
  const merged = await visitor(async (contactId, interactionId) => {
    const conversation = await owner.conversation.create({
      data: {
        tenantId: t.tenantId,
        channel: 'WEBCHAT',
        contactId,
        channelAccountId: randomUUID(),
        externalThreadId: randomUUID(),
      },
    });
    await owner.interaction.update({
      where: { id: interactionId },
      data: { contactId: null, conversationId: conversation.id },
    });
    const canonical = await owner.contact.create({ data: { tenantId: t.tenantId } });
    await owner.c360IdentityHead.create({
      data: {
        tenantId: t.tenantId,
        contactId,
        state: 'MERGED',
        canonicalContactId: canonical.id,
        stateDigest: '0'.repeat(64),
      },
    });
    await restriction('OBJECTION')(canonical.id);
  });
  skipped(merged, 'merged contact');

  // the same link to a canonical contact nobody restricted: the bot still talks
  const mergedFree = await visitor(async (contactId) => {
    const canonical = await owner.contact.create({ data: { tenantId: t.tenantId } });
    await owner.c360IdentityHead.create({
      data: {
        tenantId: t.tenantId,
        contactId,
        state: 'MERGED',
        canonicalContactId: canonical.id,
        stateDigest: '0'.repeat(64),
      },
    });
  });
  await talked(mergedFree, 'merged, unrestricted');

  // a contact merged into this customer's one keeps its objection
  const absorbed = await visitor(async (contactId) => {
    const old = await owner.contact.create({ data: { tenantId: t.tenantId } });
    await owner.c360IdentityHead.create({
      data: {
        tenantId: t.tenantId,
        contactId: old.id,
        state: 'MERGED',
        canonicalContactId: contactId,
        stateDigest: '0'.repeat(64),
      },
    });
    await restriction('OBJECTION')(old.id);
  });
  skipped(absorbed, 'merged into this contact');

  // a restriction on the whole tenant counts for every customer (last: it holds back the rest)
  skipped(await visitor(restriction('REGULATORY', { tenantWide: true })), 'tenant');
  // also for a visitor nobody knows yet (#1365): no contact, the tenant's restriction still applies
  const anonymous = await visitor(async (_contactId, interactionId) => {
    await owner.interaction.update({ where: { id: interactionId }, data: { contactId: null } });
  });
  skipped(anonymous, 'tenant, no contact');
});

test('an API step does not send the variables of a customer Contact Governance restricts', async () => {
  const t = await tenant();
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Orders',
    baseUrl: await baseUrl(),
  });
  received.length = 0;
  answer = () => ({ status: 200, body: { data: { status: 'shipped' } } });
  const document = apiDocument(connection.id, t.queueId);
  // ask first, so the customer is linked to a contact before the API step runs
  const c = await chat(t, {
    ...document,
    variables: [...document.variables, { key: 'topic', type: 'string' }],
    nodes: [
      ...document.nodes,
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'QUICK_REPLY',
          prompt: { en: 'Ready?', th: 'Ready?' },
          options: [{ portId: 'go', label: { en: 'Go', th: 'Go' } }],
          assign: 'topic',
          timeoutSec: 60,
          maxAttempts: 1,
        },
      },
    ],
    edges: [
      { edgeId: 'a1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'ask' } },
      { edgeId: 'a2', source: { nodeId: 'ask', portId: 'go' }, target: { nodeId: 'call' } },
      { edgeId: 'a3', source: { nodeId: 'ask', portId: 'noMatch' }, target: { nodeId: 'call' } },
      { edgeId: 'a4', source: { nodeId: 'ask', portId: 'timeout' }, target: { nodeId: 'closed' } },
      ...document.edges.filter((edge) => edge.edgeId !== 'e1'),
    ],
  });
  await c.send('hi');
  const contact = await owner.contact.create({ data: { tenantId: t.tenantId } });
  await owner.interaction.update({
    where: { id: (await c.interaction()).id },
    data: { contactId: contact.id },
  });
  await owner.cgRestriction.create({
    data: {
      tenantId: t.tenantId,
      contactId: contact.id,
      type: 'OBJECTION',
      scope: 'CONTACT',
      reasonCode: 'TEST',
      source: 'TEST',
      createdBy: 'test',
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  await c.send('Go');
  await c.work();
  const run = await c.run();
  const trace = (run.state as { trace: { port?: string; note?: string; nodeId?: string }[] }).trace;
  assert.ok(trace.some((e) => e.nodeId === 'call' && e.note === 'restricted'));
  assert.ok(trace.some((e) => e.nodeId === 'call' && e.port === 'failed'));
  assert.equal(received.length, 0, 'nothing reached the endpoint');
  assert.equal(
    await owner.flowOutboundRequest.count({ where: { tenantId: t.tenantId, runId: run.id } }),
    0,
  );
});

test('a participant over its monthly quota is refused and the flow takes failed', async () => {
  const t = await tenant();
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Quota bot',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
    monthlySessionLimit: 1,
  });
  const first = await chat(t, botDocument(participant.id, t.queueId));
  await first.send('hi');
  assert.equal((await first.state()).status, 'BOT');
  const second = await chat(t, botDocument(participant.id, t.queueId));
  await second.send('hi');
  assert.equal((await second.state()).status, 'WAITING');
  assert.equal(
    await owner.automationSession.count({ where: { tenantId: t.tenantId } }),
    1,
    'a refused session is not counted',
  );
});

test('the API node calls the endpoint and keeps what it answered', async () => {
  const t = await tenant();
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Orders',
    baseUrl: await baseUrl(),
  });
  received.length = 0;
  let calls = 0;
  answer = () => {
    calls += 1;
    // the first try fails, the retry succeeds
    return calls === 1
      ? { status: 503, body: {} }
      : { status: 200, body: { data: { status: 'shipped' } } };
  };
  const c = await chat(t, apiDocument(connection.id, t.queueId));
  await c.send('hi');
  await c.work();
  assert.equal(received.length, 2);
  assert.equal(received[1]!.path, '/bot/orders/A%201');
  assert.deepEqual(JSON.parse(received[1]!.body), { order: 'A 1' });
  assert.equal(received[0]!.headers['idempotency-key'], received[1]!.headers['idempotency-key']);
  const handed = await c.interaction();
  assert.equal(handed.queueId, t.queueId);
  const flow = (handed.metadata as { flow: { attached: { variables: unknown[] } } }).flow;
  assert.deepEqual(flow.attached.variables, [{ key: 'status', label: 'Status', value: 'shipped' }]);
});

test('a switched-off endpoint cannot be published, and switching it off fails running calls', async () => {
  const t = await tenant();
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Orders',
    baseUrl: await baseUrl(),
  });
  answer = () => ({ status: 200, body: { data: { status: 'x' } } });
  const c = await chat(t, apiDocument(connection.id, t.queueId));
  await t.automation.updateConnection(t.admin, connection.id, {
    expectedRevision: connection.revision,
    enabled: false,
  });
  // the call written before the switch is not sent
  received.length = 0;
  await c.send('hi');
  await c.work();
  assert.equal(received.length, 0);
  assert.equal((await c.state()).status, 'ENDED');
  const draft = await c.authoring.create(t.admin, {
    name: 'Another',
    family: 'CHAT',
    document: apiDocument(connection.id, t.queueId),
  });
  await assert.rejects(
    c.authoring.publish(t.admin, draft.id, {}),
    (error: unknown) => error instanceof FlowError && error.code === 'NOT_PUBLISHABLE',
  );
});

test('the registry: only an Admin changes it, the secret is shown once, and tenants do not mix', async () => {
  const t = await tenant();
  const other = await tenant();
  await assert.rejects(
    t.automation.createConnection(t.supervisor, { name: 'X', baseUrl: 'https://bot.example' }),
    (error: unknown) => error instanceof FlowError && error.code === 'FORBIDDEN',
  );
  await assert.rejects(
    t.automation.createConnection(t.admin, { name: 'X', baseUrl: 'ftp://bot.example' }),
    (error: unknown) => error instanceof FlowError && error.code === 'VALIDATION_FAILED',
  );
  const strict = new FlowAutomation(application, box, { allowPrivate: false });
  await assert.rejects(
    strict.createConnection(t.admin, { name: 'X', baseUrl: 'http://bot.example' }),
    (error: unknown) => error instanceof FlowError && error.code === 'VALIDATION_FAILED',
  );
  const made = await t.automation.createConnection(t.admin, {
    name: 'Bot',
    baseUrl: 'https://bot.example/v1/',
  });
  assert.equal(made.connection.baseUrl, 'https://bot.example/v1');
  assert.equal(made.connection.secretHint, made.secret.slice(-4));
  const listed = await t.automation.list(t.supervisor);
  assert.equal(listed.canEdit, false);
  assert.equal(JSON.stringify(listed).includes(made.secret), false);
  await assert.rejects(
    t.automation.createConnection(t.admin, { name: 'bot', baseUrl: 'https://bot.example' }),
    (error: unknown) => error instanceof FlowError && error.code === 'NAME_TAKEN',
  );
  const rotated = await t.automation.rotateSecret(t.admin, made.connection.id, {
    expectedRevision: made.connection.revision,
  });
  assert.notEqual(rotated.secret, made.secret);
  await assert.rejects(
    t.automation.rotateSecret(t.admin, made.connection.id, {
      expectedRevision: made.connection.revision,
    }),
    (error: unknown) => error instanceof FlowError && error.code === 'REVISION_CONFLICT',
  );
  // another tenant neither sees nor changes it, nor uses it for a participant
  assert.equal((await other.automation.list(other.admin)).connections.length, 0);
  await assert.rejects(
    other.automation.updateConnection(other.admin, made.connection.id, {
      expectedRevision: rotated.connection.revision,
      enabled: false,
    }),
    (error: unknown) => error instanceof FlowError && error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    other.automation.createParticipant(other.admin, {
      name: 'Borrowed',
      kind: 'EXTERNAL_HTTP',
      connectionId: made.connection.id,
    }),
    (error: unknown) => error instanceof FlowError && error.code === 'VALIDATION_FAILED',
  );
  // the audit keeps settings but never the secret
  const audit = await owner.automationAuditEvent.findMany({ where: { tenantId: t.tenantId } });
  assert.deepEqual(audit.map((row) => row.action).sort(), ['CREATED', 'SECRET_ROTATED']);
  assert.equal(JSON.stringify(audit).includes(made.secret), false);
  assert.equal(JSON.stringify(audit).includes(rotated.secret), false);
  // the application role reads no other tenant's rows even without a filter
  const leaked = await application.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${other.tenantId}, true)`;
    return tx.flowConnection.count();
  });
  assert.equal(leaked, 0);
});

test('the Designer options list bots and endpoints of the tenant only, without secrets', async () => {
  const t = await tenant();
  const other = await tenant();
  const { connection, secret } = await t.automation.createConnection(t.admin, {
    name: 'Orders',
    baseUrl: 'https://orders.example/api',
  });
  const { participant: outside } = await t.automation.createParticipant(t.admin, {
    name: 'Outside',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  const { participant: practice } = await t.automation.createParticipant(t.admin, {
    name: 'Practice',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
  });
  await other.automation.createParticipant(other.admin, {
    name: 'Elsewhere',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
  });
  const authoring = new FlowAuthoring(application);
  const options = await authoring.options(t.supervisor);
  assert.deepEqual(options.connections, [{ id: connection.id, name: 'Orders', enabled: true }]);
  assert.deepEqual(
    options.participants.map(({ name, usable, script }) => ({ name, usable, script: !!script })),
    [
      { name: 'Outside', usable: true, script: false },
      { name: 'Practice', usable: true, script: true },
    ],
  );
  const text = JSON.stringify(options);
  for (const hidden of [secret, connection.secretHint ?? 'none', 'orders.example'])
    assert.equal(text.includes(hidden), false);
  // an outside bot behind a switched-off endpoint cannot be reached
  await t.automation.updateConnection(t.admin, connection.id, {
    expectedRevision: connection.revision,
    enabled: false,
  });
  const after = await authoring.options(t.admin);
  assert.equal(after.participants.find((item) => item.id === outside.id)?.usable, false);
  assert.equal(after.participants.find((item) => item.id === practice.id)?.usable, true);
});

async function outsideBot(t: Awaited<ReturnType<typeof tenant>>) {
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Slow endpoint',
    baseUrl: await baseUrl(),
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Slow bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  return participant;
}

test('a request whose turn timed out is not sent, and an answer nobody holds is not taken', async () => {
  const t = await tenant();
  const participant = await outsideBot(t);
  received.length = 0;
  answer = () => ({ status: 500, body: {} });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  // the bot's turn (20 s) runs out before any worker sent the request
  c.advance(21_000);
  await c.service.tick(t.tenantId);
  assert.equal((await c.state()).status, 'WAITING');
  await c.work();
  assert.equal(
    received.filter((r) => (JSON.parse(r.body) as { event: string }).event === 'start').length,
    0,
  );
  const start = await owner.flowOutboundRequest.findFirstOrThrow({
    where: { tenantId: t.tenantId, turn: 1 },
  });
  assert.equal(start.result, 'STALE');
  assert.equal(start.payload, null);

  // a delivery whose claim was lost (another worker answered) changes nothing
  const before = (await c.state()).messages.length;
  const interaction = await c.interaction();
  await c.service.deliverFlowAnswer(
    t.tenantId,
    interaction.id,
    { type: 'participant.error', token: 'whatever', error: 'UNAVAILABLE' },
    async () => false,
  );
  assert.equal((await c.state()).messages.length, before);
});

test('a bot switched off mid-session stops at once and the flow takes failed', async () => {
  const t = await tenant();
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Practice bot',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
  });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  assert.equal((await c.state()).status, 'BOT');
  await t.automation.updateParticipant(t.admin, participant.id, {
    expectedRevision: participant.revision,
    enabled: false,
  });
  await c.send('order please');
  assert.equal((await c.state()).status, 'WAITING');
  const session = await owner.automationSession.findFirstOrThrow({
    where: { tenantId: t.tenantId },
  });
  assert.equal(session.status, 'FAILED');
});

test('a run released by the host ends its bot session', async () => {
  const t = await tenant();
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Practice bot',
    kind: 'SIMULATOR',
    script: sampleSimulatorScript(),
  });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  const interaction = await c.interaction();
  await withTenantDatabaseTransaction(application, t.tenantId, (tx) =>
    releaseFlowRun(tx, t.tenantId, interaction.id, 'TEST', new Date()),
  );
  const session = await owner.automationSession.findFirstOrThrow({
    where: { tenantId: t.tenantId },
  });
  assert.equal(session.status, 'ENDED');
  assert.ok(session.endedAt);
});

test('a bot that answers 202 replies later to its signed callback, once', async () => {
  const t = await tenant();
  const { connection, secret } = await t.automation.createConnection(t.admin, {
    name: 'Late endpoint',
    baseUrl: await baseUrl(),
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Late bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  const other = await t.automation.createConnection(t.admin, {
    name: 'Other endpoint',
    baseUrl: await baseUrl(),
  });
  received.length = 0;
  answer = () => ({ status: 202, body: {} });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  await c.work();
  const sent = JSON.parse(received.at(-1)!.body) as { sessionId: string; replyUrl: string };
  const url = flowReplyUrl(CALLBACK_BASE, t.tenantId, connection.id);
  assert.equal(sent.replyUrl, url);
  const waiting = await owner.flowOutboundRequest.findFirstOrThrow({
    where: { tenantId: t.tenantId, turn: 1 },
  });
  assert.equal(waiting.status, 'AWAITING_CALLBACK');

  const reply = (text: string, turn = 1) =>
    JSON.stringify({
      protocol: 'dc.participant.v1',
      sessionId: sent.sessionId,
      turn,
      status: 'continue',
      messages: [{ type: 'text', text }],
    });
  const post = (
    body: string,
    options: { secret?: string; tenantId?: string; connectionId?: string } = {},
  ) => {
    const target = flowReplyUrl(
      CALLBACK_BASE,
      options.tenantId ?? t.tenantId,
      options.connectionId ?? connection.id,
    );
    return c.callbacks.receive({
      tenantId: options.tenantId ?? t.tenantId,
      connectionId: options.connectionId ?? connection.id,
      rawBody: Buffer.from(body),
      signature: signature(options.secret ?? secret, Math.floor(Date.now() / 1000), {
        method: 'POST',
        url: target,
        body,
      }),
    });
  };

  // wrong secret, another tenant in the path, or another endpoint of the tenant: not taken
  assert.equal((await post(reply('x'), { secret: 'wrong' })).status, 401);
  assert.equal((await post(reply('x'), { tenantId: randomUUID() })).status, 401);
  assert.equal(
    (await post(reply('x'), { connectionId: other.connection.id, secret: other.secret })).code,
    'NOT_WAITING',
  );
  assert.equal((await post(reply('x', 7))).code, 'NOT_WAITING');
  // a signature for the body is not one for another body
  const body = reply('Hello later');
  const replay = await c.callbacks.receive({
    tenantId: t.tenantId,
    connectionId: connection.id,
    rawBody: Buffer.from(reply('Something else')),
    signature: signature(secret, Math.floor(Date.now() / 1000), { method: 'POST', url, body }),
  });
  assert.equal(replay.status, 401);

  assert.deepEqual(await post(body), { status: 200, code: 'ACCEPTED' });
  assert.deepEqual(await post(body), { status: 200, code: 'ALREADY_ANSWERED' });
  const said = (await c.state()).messages.filter((m) => m.bot && m.text === 'Hello later');
  assert.equal(said.length, 1);
  const done = await owner.flowOutboundRequest.findFirstOrThrow({ where: { id: waiting.id } });
  assert.equal(done.status, 'DONE');
  assert.equal(done.result, 'CALLBACK');
  assert.equal(done.payload, null);
});

test('a late reply that breaks the contract sends the flow down failed', async () => {
  const t = await tenant();
  const { connection, secret } = await t.automation.createConnection(t.admin, {
    name: 'Late endpoint',
    baseUrl: await baseUrl(),
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Late bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  answer = () => ({ status: 202, body: {} });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  await c.send('hi');
  await c.work();
  const sent = JSON.parse(received.at(-1)!.body) as { sessionId: string };
  const body = JSON.stringify({
    sessionId: sent.sessionId,
    turn: 1,
    status: 'continue',
    messages: [],
  });
  const result = await c.callbacks.receive({
    tenantId: t.tenantId,
    connectionId: connection.id,
    rawBody: Buffer.from(body),
    signature: signature(secret, Math.floor(Date.now() / 1000), {
      method: 'POST',
      url: flowReplyUrl(CALLBACK_BASE, t.tenantId, connection.id),
      body,
    }),
  });
  assert.deepEqual(result, { status: 422, code: 'INVALID_REPLY' });
  assert.equal((await c.state()).status, 'WAITING');
});

/** a chat with an outside bot that answers every request with 202, and a signed poster of replies */
async function lateBot() {
  const t = await tenant();
  const { connection, secret } = await t.automation.createConnection(t.admin, {
    name: 'Late endpoint',
    baseUrl: await baseUrl(),
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Late bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  answer = () => ({ status: 202, body: {} });
  const c = await chat(t, botDocument(participant.id, t.queueId));
  const url = flowReplyUrl(CALLBACK_BASE, t.tenantId, connection.id);
  const sessionId = async () =>
    (await owner.automationSession.findFirstOrThrow({ where: { tenantId: t.tenantId } })).id;
  const reply = async (text: string) =>
    JSON.stringify({
      protocol: 'dc.participant.v1',
      sessionId: await sessionId(),
      turn: 1,
      status: 'continue',
      messages: [{ type: 'text', text }],
    });
  const post = (body: string, at = Math.floor(Date.now() / 1000)) =>
    c.callbacks.receive({
      tenantId: t.tenantId,
      connectionId: connection.id,
      rawBody: Buffer.from(body),
      signature: signature(secret, at, { method: 'POST', url, body }),
    });
  return { t, c, connection, participant, reply, post };
}

test('a reply that arrives before the 202 reached the worker is taken', async () => {
  const { t, c, reply, post } = await lateBot();
  await c.send('hi');
  // the worker has sent the request and waits for its answer: the row is SENDING
  await owner.flowOutboundRequest.updateMany({
    where: { tenantId: t.tenantId, turn: 1 },
    data: { status: 'SENDING', lockedAt: new Date(), lockedBy: 'another-worker' },
  });
  assert.deepEqual(await post(await reply('Quick answer')), { status: 200, code: 'ACCEPTED' });
  assert.ok((await c.state()).messages.some((m) => m.bot && m.text === 'Quick answer'));
});

test('a reply after the turn timed out is refused and nobody sees it', async () => {
  const { t, c, reply, post } = await lateBot();
  await c.send('hi');
  await c.work();
  c.advance(21_000);
  await c.service.tick(t.tenantId);
  assert.equal((await c.state()).status, 'WAITING');
  assert.deepEqual(await post(await reply('Too late')), { status: 409, code: 'NOT_WAITING' });
  assert.equal(
    (await c.state()).messages.some((m) => m.text === 'Too late'),
    false,
  );
  const row = await owner.flowOutboundRequest.findFirstOrThrow({
    where: { tenantId: t.tenantId, turn: 1 },
  });
  assert.equal(row.result, 'STALE');
});

test('two deliveries of one reply at once: one is taken', async () => {
  const { c, reply, post } = await lateBot();
  await c.send('hi');
  await c.work();
  const body = await reply('Once');
  const results = await Promise.all([post(body), post(body)]);
  assert.deepEqual(results.map((r) => r.code).sort(), ['ACCEPTED', 'ALREADY_ANSWERED']);
  assert.equal((await c.state()).messages.filter((m) => m.text === 'Once').length, 1);
});

test('old, oversized, non-JSON replies and switched-off bots or endpoints are refused', async () => {
  const { t, c, connection, participant, reply, post } = await lateBot();
  await c.send('hi');
  await c.work();
  const body = await reply('x');
  assert.equal((await post(body, Math.floor(Date.now() / 1000) - 400)).status, 401);
  assert.equal((await post('x'.repeat(70_000))).status, 413);
  assert.equal(
    (
      await c.callbacks.receive({
        tenantId: t.tenantId,
        connectionId: connection.id,
        rawBody: undefined,
        signature: signature('s', Math.floor(Date.now() / 1000), {
          method: 'POST',
          url: CALLBACK_BASE,
          body: '',
        }),
      })
    ).status,
    415,
  );
  await t.automation.updateParticipant(t.admin, participant.id, {
    expectedRevision: participant.revision,
    enabled: false,
  });
  assert.equal((await post(body)).code, 'NOT_WAITING');
  await t.automation.updateConnection(t.admin, connection.id, {
    expectedRevision: connection.revision,
    enabled: false,
  });
  assert.equal((await post(body)).status, 401);
});

/** #1365: a voice flow that hands the call to a bot and hangs up on every exit */
function voiceBotDocument(participantId: string): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'bot',
        type: 'BOT',
        config: { participantId, turnTimeoutSec: 10, sessionTimeoutSec: 300 },
      },
      { nodeId: 'bye', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e0', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'bot' } },
      ...['resolved', 'handoff', 'failed', 'timeout'].map((portId) => ({
        edgeId: `e-${portId}`,
        source: { nodeId: 'bot', portId },
        target: { nodeId: 'bye' },
      })),
    ],
    settings: { fallbackNodeId: 'bye' },
  };
}

test('a voice bot has an outside number, and only a voice flow can hand a call to it', async () => {
  const t = await tenant();
  const { connection } = await t.automation.createConnection(t.admin, {
    name: 'Voice bot endpoint',
    baseUrl: await baseUrl(),
  });
  const refused = (field: string) => (error: unknown) =>
    error instanceof FlowError &&
    error.code === 'VALIDATION_FAILED' &&
    error.detail.field === field;
  for (const dialNumber of [undefined, '1234', '0812345678; drop', 'sip:bot@example.com'])
    await assert.rejects(
      t.automation.createParticipant(t.admin, {
        name: 'Voice bot',
        kind: 'VOICE_SIP',
        connectionId: connection.id,
        dialNumber,
        monthlySessionLimit: 100,
      }),
      refused('dialNumber'),
    );
  await assert.rejects(
    t.automation.createParticipant(t.admin, {
      name: 'Chat bot',
      kind: 'EXTERNAL_HTTP',
      connectionId: connection.id,
      dialNumber: '0820000001',
    }),
    refused('dialNumber'),
  );
  const { participant: voiceBot } = await t.automation.createParticipant(t.admin, {
    name: 'Voice bot',
    kind: 'VOICE_SIP',
    connectionId: connection.id,
    dialNumber: ' 0820000001 ',
    monthlySessionLimit: 100,
  });
  assert.equal(voiceBot.kind, 'VOICE_SIP');
  assert.equal(voiceBot.dialNumber, '0820000001');
  const { participant: changed } = await t.automation.updateParticipant(t.admin, voiceBot.id, {
    expectedRevision: voiceBot.revision,
    dialNumber: '+6620000001',
  });
  assert.equal(changed.dialNumber, '+6620000001');
  await assert.rejects(
    t.automation.updateParticipant(t.admin, voiceBot.id, {
      expectedRevision: changed.revision,
      dialNumber: 'x',
    }),
    refused('dialNumber'),
  );
  // every call to a voice bot is an outside call: it always has a monthly limit (owner, 24 Dec 2026)
  await assert.rejects(
    t.automation.createParticipant(t.admin, {
      name: 'Voice bot without limit',
      kind: 'VOICE_SIP',
      connectionId: connection.id,
      dialNumber: '0820000002',
    }),
    refused('monthlySessionLimit'),
  );
  await assert.rejects(
    t.automation.updateParticipant(t.admin, voiceBot.id, {
      expectedRevision: changed.revision,
      monthlySessionLimit: null,
    }),
    refused('monthlySessionLimit'),
  );
  const { participant: chatBot } = await t.automation.createParticipant(t.admin, {
    name: 'Chat bot',
    kind: 'EXTERNAL_HTTP',
    connectionId: connection.id,
  });
  assert.equal(chatBot.dialNumber, null);

  const authoring = new FlowAuthoring(application);
  const notPublishable = (error: unknown) =>
    error instanceof FlowError && error.code === 'NOT_PUBLISHABLE';
  const voice = await authoring.create(t.admin, {
    name: 'Voice bot flow',
    family: 'VOICE',
    document: voiceBotDocument(voiceBot.id),
  });
  await authoring.publish(t.admin, voice.id, {});
  const voiceWithChatBot = await authoring.create(t.admin, {
    name: 'Voice flow, chat bot',
    family: 'VOICE',
    document: voiceBotDocument(chatBot.id),
  });
  await assert.rejects(authoring.publish(t.admin, voiceWithChatBot.id, {}), notPublishable);
  const chatWithVoiceBot = await authoring.create(t.admin, {
    name: 'Chat flow, voice bot',
    family: 'CHAT',
    document: botDocument(voiceBot.id, t.queueId),
  });
  await assert.rejects(authoring.publish(t.admin, chatWithVoiceBot.id, {}), notPublishable);
});

test('a voice bot gets its request with a replyUrl, and its signed report is kept for the voice host', async () => {
  const t = await tenant();
  const { connection, secret } = await t.automation.createConnection(t.admin, {
    name: 'Voice bot endpoint',
    baseUrl: await baseUrl(),
  });
  const { participant } = await t.automation.createParticipant(t.admin, {
    name: 'Voice bot',
    kind: 'VOICE_SIP',
    connectionId: connection.id,
    dialNumber: '0820000001',
    monthlySessionLimit: 100,
  });
  const authoring = new FlowAuthoring(application);
  const flow = await authoring.create(t.admin, {
    name: 'Voice bot flow',
    family: 'VOICE',
    document: voiceBotDocument(participant.id),
  });
  await authoring.publish(t.admin, flow.id, {});
  const { publishedVersionId } = await owner.flow.findFirstOrThrow({
    where: { tenantId: t.tenantId, id: flow.id },
  });
  // what the voice flow host in the telephony node writes when the BOT node starts (router voice-flow-bot.ts)
  const interaction = await owner.interaction.create({
    data: {
      tenantId: t.tenantId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'QUEUED',
      externalId: randomUUID(),
    },
  });
  const token = 'r1.b1';
  const wait = {
    kind: 'PARTICIPANT',
    nodeId: 'bot',
    token,
    sessionKey: 'bot.1.1',
    turn: 1,
    phase: 'PARTICIPANT',
  };
  const run = await owner.flowRun.create({
    data: {
      tenantId: t.tenantId,
      interactionId: interaction.id,
      flowId: flow.id,
      flowVersionId: publishedVersionId!,
      entryKind: 'VOICE_DESTINATION',
      entryId: randomUUID(),
      status: 'WAITING',
      state: { status: 'WAITING', wait, vars: {}, trace: [] },
    },
  });
  const session = await owner.automationSession.create({
    data: {
      tenantId: t.tenantId,
      participantId: participant.id,
      runId: run.id,
      interactionId: interaction.id,
      sessionKey: 'bot.1.1',
      turns: 1,
    },
  });
  await owner.flowOutboundRequest.create({
    data: {
      tenantId: t.tenantId,
      runId: run.id,
      interactionId: interaction.id,
      kind: 'PARTICIPANT',
      token,
      sessionId: session.id,
      turn: 1,
      participantId: participant.id,
      payload: {
        protocol: 'dc.participant.v1',
        sessionId: session.id,
        interactionId: interaction.id,
        channel: 'VOICE',
        turn: 1,
        event: 'start',
        language: 'th',
        inputs: {},
        deadlineMs: 10_000,
      },
    },
  });
  const chatAnswers: string[] = [];
  const deliver = deliverFlowAnswerTo(application, async (_tenantId, interactionId) => {
    chatAnswers.push(interactionId);
  });
  const worker = new FlowOutboundWorker(application, box, deliver, {
    allowPrivate: true,
    replyUrl: (tenantId, connectionId) => flowReplyUrl(CALLBACK_BASE, tenantId, connectionId),
  });
  received.length = 0;
  answer = () => ({ status: 202, body: {} });
  await worker.runVoice();
  const sent = JSON.parse(received.at(-1)!.body) as { replyUrl: string; channel: string };
  assert.equal(sent.channel, 'VOICE');
  assert.equal(sent.replyUrl, flowReplyUrl(CALLBACK_BASE, t.tenantId, connection.id));
  const start = await owner.flowOutboundRequest.findFirstOrThrow({
    where: { tenantId: t.tenantId, turn: 1 },
  });
  assert.equal(start.status, 'AWAITING_CALLBACK');

  const callbacks = new FlowCallbacks(application, box, deliver, {
    callbackBaseUrl: CALLBACK_BASE,
  });
  const body = JSON.stringify({
    protocol: 'dc.participant.v1',
    sessionId: session.id,
    turn: 1,
    status: 'resolved',
    messages: [],
    outputs: { intent: 'balance' },
  });
  const url = flowReplyUrl(CALLBACK_BASE, t.tenantId, connection.id);
  const result = await callbacks.receive({
    tenantId: t.tenantId,
    connectionId: connection.id,
    rawBody: Buffer.from(body),
    signature: signature(secret, Math.floor(Date.now() / 1000), { method: 'POST', url, body }),
  });
  assert.deepEqual(result, { status: 200, code: 'ACCEPTED' });
  assert.deepEqual(chatAnswers, [], 'a voice flow is not a chat');
  const kept = await owner.automationSession.findFirstOrThrow({ where: { id: session.id } });
  assert.equal((kept.voiceAnswer as { token: string }).token, token);
  assert.equal((kept.voiceAnswer as { reply: { status: string } }).reply.status, 'resolved');
  const woken = await owner.flowRun.findFirstOrThrow({ where: { id: run.id } });
  assert.ok(woken.wakeAt && woken.wakeAt.getTime() <= Date.now() + 1000, 'the run is due');
});
