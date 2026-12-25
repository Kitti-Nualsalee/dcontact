import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { loadFlowCustomer, loadSurveyEnvironment, surveyKeyOf } from '@d-contact/router';
import { FlowAuthoring } from './flow-authoring.js';
import { createChatFlowHost } from './flow-chat-wiring.js';
import { withTenantDatabaseTransaction } from '@d-contact/db';
import { WebchatHub } from './webchat-hub.js';
import { WebchatService } from './webchat-service.js';
import { saveWebchatWidget } from './webchat-widget.js';

// #1372 6g a flow survey keys its customers with this secret; without it no survey is asked
process.env.FLOW_SURVEY_KEY_SECRET ??= 'flow-survey-integration-test-secret-0123456789';

const owner = new PrismaClient();
// The application role does not bypass RLS, as in production.
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});
after(async () => {
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

async function user(
  tenantId: string,
  teamId: string | null,
  role: 'AGENT' | 'ADMIN' | 'SUPERVISOR',
  online = true,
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
  if (role === 'AGENT' && online)
    await owner.agentStateLog.create({ data: { tenantId, userId: id, state: 'AVAILABLE' } });
  return { tenantId, userId: id };
}

/** A support flow: greet, ask a topic, queue the work by topic; out of hours it says so and ends. */
function supportFlow(ids: { support: string; billing: string; schedule: string }): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'topic', type: 'string', label: 'Topic', showToAgent: true, reportable: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'hours',
        type: 'CONDITION',
        config: { kind: 'BUSINESS_HOURS', scheduleId: ids.schedule },
      },
      { nodeId: 'hello', type: 'PLAY', config: { text: { en: 'Hello', th: 'Hello' } } },
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'QUICK_REPLY',
          prompt: { en: 'What do you need?', th: 'What do you need?' },
          options: [
            { portId: 'support', label: { en: 'Support', th: 'Support' } },
            { portId: 'billing', label: { en: 'Billing', th: 'Billing' } },
          ],
          assign: 'topic',
          timeoutSec: 60,
          maxAttempts: 2,
        },
      },
      { nodeId: 'toSupport', type: 'QUEUE', config: { queue: { value: ids.support } } },
      { nodeId: 'toBilling', type: 'QUEUE', config: { queue: { value: ids.billing } } },
      {
        nodeId: 'closed',
        type: 'END',
        config: { text: { en: 'We are closed', th: 'We are closed' } },
      },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'hours' } },
      { edgeId: 'e2', source: { nodeId: 'hours', portId: 'open' }, target: { nodeId: 'hello' } },
      { edgeId: 'e3', source: { nodeId: 'hours', portId: 'closed' }, target: { nodeId: 'closed' } },
      { edgeId: 'e4', source: { nodeId: 'hello', portId: 'next' }, target: { nodeId: 'ask' } },
      {
        edgeId: 'e5',
        source: { nodeId: 'ask', portId: 'support' },
        target: { nodeId: 'toSupport' },
      },
      {
        edgeId: 'e6',
        source: { nodeId: 'ask', portId: 'billing' },
        target: { nodeId: 'toBilling' },
      },
      {
        edgeId: 'e7',
        source: { nodeId: 'ask', portId: 'noMatch' },
        target: { nodeId: 'toSupport' },
      },
      {
        edgeId: 'e8',
        source: { nodeId: 'ask', portId: 'timeout' },
        target: { nodeId: 'toSupport' },
      },
      {
        edgeId: 'e9',
        source: { nodeId: 'toSupport', portId: 'failed' },
        target: { nodeId: 'closed' },
      },
      {
        edgeId: 'e10',
        source: { nodeId: 'toBilling', portId: 'failed' },
        target: { nodeId: 'closed' },
      },
    ],
    settings: { fallbackNodeId: 'toSupport' },
  };
}

/** #1372 the same flow with the customer looked up first; found or not, it goes on to the hours */
function identifyFirst(document: FlowDocumentV1): FlowDocumentV1 {
  return {
    ...document,
    variables: [...document.variables, { key: 'customer', type: 'string' }],
    nodes: [
      { nodeId: 'who', type: 'IDENTIFY', config: { assign: [{ field: 'name', var: 'customer' }] } },
      ...document.nodes,
    ],
    edges: [
      { edgeId: 'w0', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'who' } },
      { edgeId: 'w1', source: { nodeId: 'who', portId: 'found' }, target: { nodeId: 'hours' } },
      { edgeId: 'w2', source: { nodeId: 'who', portId: 'notFound' }, target: { nodeId: 'hours' } },
      ...document.edges.filter((edge) => edge.source.nodeId !== 'start'),
    ],
  };
}

async function fixture(options: {
  open: boolean;
  agentOnline?: boolean;
  closedToday?: boolean;
  identify?: boolean;
  /** #1372 6g a flow of the test's own instead of the support flow */
  document?: FlowDocumentV1;
}) {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const defaultQueue = randomUUID();
  const support = randomUUID();
  const billing = randomUUID();
  const schedule = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Flow Shop',
      slug: `flowchat-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Chat' } });
  for (const [id, name] of [
    [defaultQueue, 'Default'],
    [support, 'Support'],
    [billing, 'Billing'],
  ] as const)
    await owner.queue.create({ data: { id, tenantId, teamId, name, channels: ['WEBCHAT'] } });
  // open every day all day, or never
  await owner.businessHours.create({
    data: {
      id: schedule,
      tenantId,
      name: 'Hours',
      timezone: 'Asia/Bangkok',
      status: 'ACTIVE',
      weekly: options.open
        ? [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '24:00' }))
        : [],
    },
  });
  if (options.closedToday) {
    // #1214: the schedule observes a closure set whose closure covers today
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
    const set = await owner.businessClosureSet.create({ data: { tenantId, name: 'Closures' } });
    await owner.businessClosure.create({
      data: { tenantId, setId: set.id, name: 'Event', startDate: day(-2), endDate: day(2) },
    });
    await owner.businessHours.update({ where: { id: schedule }, data: { closureSetId: set.id } });
  }
  const admin = await user(tenantId, null, 'ADMIN');
  const agent = await user(tenantId, teamId, 'AGENT', options.agentOnline ?? true);
  const saved = await saveWebchatWidget(
    application,
    admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: defaultQueue,
      allowedOrigins: ['https://shop.test/'],
      greetingTh: 'hello th',
      greetingEn: 'hello en',
      maxChatsPerAgent: 2,
      idleTimeoutSec: 600,
    },
    'test',
  );
  const widgetId = saved.widget.id!;
  const authoring = new FlowAuthoring(application);
  const flow = await authoring.create(admin, {
    name: 'Support',
    family: 'CHAT',
    document:
      options.document ??
      (options.identify
        ? identifyFirst(supportFlow({ support, billing, schedule }))
        : supportFlow({ support, billing, schedule })),
  });
  await authoring.publish(admin, flow.id, {});
  await authoring.bindEntry(admin, 'WEBCHAT_WIDGET', widgetId, {
    flowId: flow.id,
    expectedRevision: 1,
  });

  let now = new Date();
  const clock = () => now;
  const service = new WebchatService(application, new WebchatHub(), {
    now: clock,
    flows: createChatFlowHost(clock),
  });
  const session = await service.startSession(tenantId, widgetId, {
    origin: 'https://shop.test',
    locale: 'en',
  });
  const visitor = {
    send: async (text: string, quickReplyId?: string) => {
      const sent = await service.visitorSend(tenantId, session.sessionId, session.token, {
        clientMessageId: randomUUID(),
        text,
        ...(quickReplyId ? { quickReplyId } : {}),
      });
      await service.settled();
      return sent;
    },
    state: () => service.sessionState(tenantId, session.sessionId, session.token),
    end: () => service.visitorEnd(tenantId, session.sessionId, session.token),
  };
  const interaction = async () =>
    owner.interaction.findFirstOrThrow({
      where: { tenantId, metadata: { path: ['webchat', 'sessionId'], equals: session.sessionId } },
    });
  const run = async () =>
    owner.flowRun.findFirstOrThrow({
      where: { tenantId, interactionId: (await interaction()).id },
    });
  return {
    tenantId,
    widgetId,
    admin,
    authoring,
    flowId: flow.id,
    schedule,
    clock,
    support,
    billing,
    defaultQueue,
    agent,
    service,
    visitor,
    interaction,
    run,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

test('in hours: the flow greets, asks, and hands the chat to the queue the customer picked', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  let state = await f.visitor.state();
  assert.equal(state.status, 'BOT');
  const bot = state.messages.filter((m) => m.bot);
  assert.deepEqual(
    bot.map((m) => m.text),
    ['Hello', 'What do you need?'],
  );
  assert.deepEqual(bot[1]!.quickReplies, [
    { id: 'support', label: 'Support' },
    { id: 'billing', label: 'Billing' },
  ]);
  // in the flow the work has no queue: nobody is offered it
  const waiting = await f.interaction();
  assert.equal(waiting.state, 'QUEUED');
  assert.equal(waiting.queueId, null);
  assert.equal((await f.service.agentChats(f.agent)).chats.length, 0);

  await f.visitor.send('Billing', 'billing');
  state = await f.visitor.state();
  assert.equal(state.status, 'WAITING');
  const handed = await f.interaction();
  assert.equal(handed.queueId, f.billing);
  const flow = (handed.metadata as { flow: { attached: { variables: unknown[] } } }).flow;
  assert.deepEqual(flow.attached.variables, [{ key: 'topic', label: 'Topic', value: 'billing' }]);
  const run = await f.run();
  assert.equal(run.status, 'HANDED_OFF');
  assert.equal(run.outcome, 'QUEUED');
  assert.ok(run.endedAt);
  // the round offers it to the Agent now that it has a queue
  await f.service.tick(f.tenantId);
  assert.equal((await f.service.agentChats(f.agent)).chats.length, 1);
});

test('a closure closes a schedule that is otherwise open (#1214)', async () => {
  const f = await fixture({ open: true, closedToday: true });
  await f.visitor.send('hi');
  const state = await f.visitor.state();
  assert.equal(state.status, 'ENDED');
  assert.deepEqual(
    state.messages.filter((m) => m.bot).map((m) => m.text),
    ['We are closed'],
  );
});

test('out of hours: the flow answers with no Agent online and finishes the chat itself', async () => {
  const f = await fixture({ open: false, agentOnline: false });
  // a widget bound to a flow takes chats even when no Agent is signed in
  const boot = await f.service.bootstrap(f.tenantId, f.widgetId);
  assert.equal(boot.staffed, true);
  await f.visitor.send('hi');
  const state = await f.visitor.state();
  assert.equal(state.status, 'ENDED');
  assert.equal(state.endReason, 'FLOW_ENDED');
  assert.deepEqual(
    state.messages.filter((m) => m.bot).map((m) => m.text),
    ['We are closed'],
  );
  const done = await f.interaction();
  assert.equal(done.state, 'COMPLETED');
  assert.equal((done.metadata as { flow: { resolvedBy: string } }).flow.resolvedBy, 'AUTOMATION');
  assert.equal((await f.run()).outcome, 'ENDED');
});

test('a prompt that times out follows its timeout exit on the next round', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  assert.ok((await f.run()).wakeAt);
  f.advance(61_000);
  // the visitor's page still asks for news
  await f.visitor.state();
  await f.service.tick(f.tenantId);
  const handed = await f.interaction();
  assert.equal(handed.queueId, f.support);
  assert.equal((await f.run()).wakeAt, null);
});

test('a visitor who ends the chat in the flow abandons the run', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  await f.visitor.end();
  assert.equal((await f.interaction()).state, 'ABANDONED');
  const run = await f.run();
  assert.equal(run.status, 'ENDED');
  assert.equal(run.outcome, 'ABANDONED');
  assert.equal(run.wakeAt, null);
});

test('a flow message does not start the silence timeout of the chat an Agent takes later', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  const conversation = await owner.conversation.findFirstOrThrow({
    where: { id: (await f.interaction()).conversationId! },
  });
  assert.equal(conversation.lastAgentMessageAt, null);
});

test("flows switched off: a chat left in a flow goes to the entry point's own queue", async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  // the same database, a deployment restarted with FLOWS=off
  const off = new WebchatService(application, new WebchatHub(), { now: f.clock });
  await off.tick(f.tenantId);
  const released = await f.interaction();
  assert.equal(released.queueId, f.defaultQueue);
  const run = await f.run();
  assert.equal(run.status, 'FAILED');
  assert.equal(run.wakeAt, null);
  assert.equal((released.metadata as { flow: { failed: string } }).flow.failed, 'FLOWS_OFF');
  // the results show where it stood and why
  const summary = await f.authoring.runSummary(f.admin, f.flowId, {});
  assert.deepEqual(summary.stoppedAt, [{ nodeId: 'ask', outcome: 'FAILED', runs: 1 }]);
  assert.ok(summary.steps.some((step) => step.nodeId === 'ask'));
  const [item] = (await f.authoring.runs(f.admin, f.flowId, {})).items;
  assert.equal(item!.failureReason, 'FLOWS_OFF');
  assert.equal(item!.nodeId, 'ask');
});

test('a run keeps the version it started with when a new one is published', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  const before = await f.run();
  const live = await f.authoring.detail(f.admin, f.flowId);
  await f.authoring.createDraft(f.admin, f.flowId, { fromVersionId: live.versions[0]!.id });
  await f.authoring.publish(f.admin, f.flowId, {});
  await f.visitor.send('Support', 'support');
  const after = await f.run();
  assert.equal(after.flowVersionId, before.flowVersionId);
  assert.equal((await f.interaction()).queueId, f.support);
  // a rollback publishes the first version again as it was compiled then
  const versions = (await f.authoring.detail(f.admin, f.flowId)).versions;
  const first = await owner.flowVersion.findFirstOrThrow({ where: { id: versions.at(-1)!.id } });
  await f.authoring.publish(f.admin, f.flowId, { versionId: first.id });
  const rolled = await owner.flowVersion.findFirstOrThrow({ where: { id: first.id } });
  assert.equal(rolled.status, 'PUBLISHED');
  assert.deepEqual(rolled.publishedAt, first.publishedAt);
});

test('a visitor who ends the chat after its prompt timed out still ends it cleanly', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  f.advance(61_000);
  await Promise.all([f.visitor.end(), f.service.tick(f.tenantId)]);
  const run = await f.run();
  assert.ok(run.endedAt);
  assert.equal(run.wakeAt, null);
  const work = await f.interaction();
  // either the visitor's end or the timeout won; never both, never neither
  assert.ok(
    (work.state === 'ABANDONED' && run.outcome === 'ABANDONED') ||
      (work.queueId === f.support && run.outcome === 'QUEUED'),
  );
});

test('another tenant sees no flow run, and the application role cannot change audit events', async () => {
  const a = await fixture({ open: true });
  const b = await fixture({ open: true });
  await a.visitor.send('hi');
  const runs = await withTenantDatabaseTransaction(application, b.tenantId, (tx) =>
    tx.flowRun.count({ where: { tenantId: a.tenantId } }),
  );
  assert.equal(runs, 0);
  await assert.rejects(
    withTenantDatabaseTransaction(application, a.tenantId, (tx) =>
      tx.flowAuditEvent.deleteMany({ where: { tenantId: a.tenantId } }),
    ),
  );
});

test('a web chat is not handed to a queue nobody answers: the flow takes its failed exit', async () => {
  const f = await fixture({ open: true, agentOnline: false });
  await f.visitor.send('hi');
  await f.visitor.send('Billing', 'billing');
  const state = await f.visitor.state();
  assert.equal(state.status, 'ENDED');
  assert.equal(state.endReason, 'FLOW_ENDED');
  assert.equal(state.messages.filter((m) => m.bot).at(-1)?.text, 'We are closed');
  assert.equal((await f.interaction()).queueId, null);
});

test('run results: the summary counts outcomes and exits per step; only an Admin sees answers', async () => {
  const f = await fixture({ open: true });
  await f.visitor.send('hi');
  await f.visitor.send('Billing', 'billing');
  const other = await f.service.startSession(f.tenantId, f.widgetId, {
    origin: 'https://shop.test',
    locale: 'en',
  });
  await f.service.visitorSend(f.tenantId, other.sessionId, other.token, {
    clientMessageId: randomUUID(),
    text: 'hi',
  });
  await f.service.settled();
  await f.service.visitorEnd(f.tenantId, other.sessionId, other.token);

  const summary = await f.authoring.runSummary(f.admin, f.flowId, {});
  assert.equal(summary.days, 7);
  assert.equal(summary.total, 2);
  assert.equal(summary.inProgress, 0);
  assert.deepEqual(summary.outcomes, {
    QUEUED: 1,
    ENDED: 0,
    TRANSFERRED: 0,
    ABANDONED: 1,
    FAILED: 0,
  });
  const ask = summary.steps.find((s) => s.nodeId === 'ask');
  assert.equal(ask?.runs, 2);
  assert.equal(ask?.ports.billing, 1);
  assert.equal(summary.steps.find((s) => s.nodeId === 'hours')?.ports.open, 2);
  assert.deepEqual(summary.stoppedAt, [{ nodeId: 'ask', outcome: 'ABANDONED', runs: 1 }]);

  const page = await f.authoring.runs(f.admin, f.flowId, {});
  assert.equal(page.items.length, 2);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(
    page.items.map((item) => item.outcome),
    ['ABANDONED', 'QUEUED'],
  );
  assert.equal(page.items[0]!.nodeId, 'ask');
  assert.equal(page.items[1]!.version, 1);
  const queued = await f.authoring.runs(f.admin, f.flowId, { outcome: 'QUEUED' });
  assert.deepEqual(
    queued.items.map((item) => item.id),
    [page.items[1]!.id],
  );

  const handed = page.items[1]!;
  const forAdmin = await f.authoring.run(f.admin, f.flowId, handed.id);
  assert.ok(forAdmin.trace.some((entry) => entry.nodeId === 'ask' && entry.port === 'billing'));
  assert.ok(forAdmin.trace.some((entry) => entry.value !== undefined));
  assert.equal(forAdmin.valuesHidden, false);
  const supervisor = await user(f.tenantId, null, 'SUPERVISOR');
  const forSupervisor = await f.authoring.run(supervisor, f.flowId, handed.id);
  assert.equal(forSupervisor.trace.length, forAdmin.trace.length);
  assert.ok(forSupervisor.trace.every((entry) => entry.value === undefined));
  assert.equal(forSupervisor.valuesHidden, true);
  // a field the trace gains later does not reach a Supervisor until it is allowed
  await owner.$executeRaw`
    UPDATE flow_runs SET state = jsonb_set(state, '{trace,0,botText}', '"said something"')
    WHERE tenant_id = ${f.tenantId}::uuid AND id = ${handed.id}::uuid`;
  const later = await f.authoring.run(supervisor, f.flowId, handed.id);
  assert.ok(later.trace.every((entry) => !('botText' in entry)));
  // a Supervisor reads the summary too
  assert.equal((await f.authoring.runSummary(supervisor, f.flowId, { days: '1' })).total, 2);

  await assert.rejects(f.authoring.runSummary(f.admin, f.flowId, { days: '31' }), {
    code: 'VALIDATION_FAILED',
  });
  await assert.rejects(f.authoring.runs(f.admin, f.flowId, { outcome: 'LOST' }), {
    code: 'VALIDATION_FAILED',
  });
  // keyset pages: after the newest run comes the older one
  const next = await f.authoring.runs(f.admin, f.flowId, {
    cursor: `${page.items[0]!.startedAt}_${page.items[0]!.id}`,
  });
  assert.deepEqual(
    next.items.map((item) => item.id),
    [handed.id],
  );
  for (const cursor of ['nope', '+010000-01-01T00:00:00.000Z_x', `2026-12-13_${handed.id}_x`])
    await assert.rejects(f.authoring.runs(f.admin, f.flowId, { cursor }), {
      code: 'VALIDATION_FAILED',
    });
  assert.equal(
    (await f.authoring.runs(f.admin, f.flowId, { outcome: 'IN_PROGRESS' })).items.length,
    0,
  );
  const live = (await f.authoring.detail(f.admin, f.flowId)).versions[0]!;
  assert.equal((await f.authoring.runSummary(f.admin, f.flowId, { versionId: live.id })).total, 2);
  const agent = await user(f.tenantId, null, 'AGENT');
  await assert.rejects(f.authoring.runs(agent, f.flowId, {}), { code: 'FORBIDDEN' });
  // another tenant does not find the flow or the run
  const b = await fixture({ open: true });
  const otherVersion = (await b.authoring.detail(b.admin, b.flowId)).versions[0]!;
  await assert.rejects(f.authoring.runs(f.admin, f.flowId, { versionId: otherVersion.id }), {
    code: 'NOT_FOUND',
  });
  await assert.rejects(f.authoring.runs(b.admin, f.flowId, {}), { code: 'NOT_FOUND' });
  await assert.rejects(f.authoring.run(b.admin, f.flowId, handed.id), { code: 'NOT_FOUND' });
  await assert.rejects(f.authoring.runSummary(b.admin, f.flowId, {}), { code: 'NOT_FOUND' });
});

test('#1372 a web chat nobody linked yet is not found; a LINE user kept in Customer 360 is', async () => {
  const f = await fixture({ open: true, identify: true });
  await f.visitor.send('hi');
  const state = (await f.run()).state as {
    vars: Record<string, unknown>;
    trace: { nodeId: string; port?: string }[];
  };
  assert.deepEqual(
    state.trace.filter((entry) => entry.nodeId === 'who').map((entry) => entry.port),
    ['notFound'],
  );
  assert.equal(state.vars.customer, null);

  // the same lookup on a LINE conversation finds the customer by the LINE user
  const interaction = await f.interaction();
  const contactId = randomUUID();
  const lineUser = `U${randomUUID().replace(/-/g, '')}`;
  await owner.contact.create({ data: { id: contactId, tenantId: f.tenantId, company: 'ACME' } });
  await owner.contactIdentity.create({
    data: { tenantId: f.tenantId, contactId, type: 'LINE', value: lineUser },
  });
  const conversation = await owner.conversation.create({
    data: {
      tenantId: f.tenantId,
      channel: 'LINE',
      channelAccountId: 'oa-test',
      externalThreadId: lineUser,
    },
  });
  await owner.interaction.update({
    where: { id: interaction.id },
    data: { conversationId: conversation.id },
  });
  const lookup = () =>
    withTenantDatabaseTransaction(application, f.tenantId, (tx) =>
      loadFlowCustomer(tx, f.tenantId, interaction.id),
    );
  assert.deepEqual(await lookup(), { name: null, company: 'ACME', vip: false });
  // a customer someone linked comes first
  const linked = randomUUID();
  await owner.contact.create({
    data: { id: linked, tenantId: f.tenantId, displayName: 'Linked', vip: true },
  });
  await owner.conversation.update({ where: { id: conversation.id }, data: { contactId: linked } });
  assert.deepEqual(await lookup(), { name: 'Linked', company: null, vip: true });
  // another tenant's lookup sees nothing
  const other = await fixture({ open: true });
  assert.equal(
    await withTenantDatabaseTransaction(application, other.tenantId, (tx) =>
      loadFlowCustomer(tx, other.tenantId, interaction.id),
    ),
    null,
  );
});

/** #1372 6g a survey, then a closing message for each of its exits */
function surveyFlow(): FlowDocumentV1 {
  const end = (nodeId: string, text: string) => ({
    nodeId,
    type: 'END' as const,
    config: { text: { th: text, en: text } },
  });
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [{ key: 'score', type: 'number' }],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'SURVEY',
        config: {
          kind: 'CSAT',
          prompt: { th: 'How did we do?', en: 'How did we do?' },
          timeoutSec: 60,
          maxAttempts: 1,
          assign: 'score',
          samplePercent: 100,
          suppressDays: 30,
        },
      },
      end('thanks', 'Thanks'),
      end('none', 'No answer'),
      end('skip', 'Skipped'),
    ],
    edges: [
      { edgeId: 's0', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'ask' } },
      { edgeId: 's1', source: { nodeId: 'ask', portId: 'answered' }, target: { nodeId: 'thanks' } },
      { edgeId: 's2', source: { nodeId: 'ask', portId: 'noAnswer' }, target: { nodeId: 'none' } },
      { edgeId: 's3', source: { nodeId: 'ask', portId: 'skipped' }, target: { nodeId: 'skip' } },
    ],
    settings: { fallbackNodeId: 'none' },
  } as FlowDocumentV1;
}

test('#1372 6g a chat survey asks with buttons 1-5 and keeps the score, not who gave it', async () => {
  const f = await fixture({ open: true, document: surveyFlow() });
  await f.visitor.send('hi');
  let state = await f.visitor.state();
  const asked = state.messages.filter((m) => m.bot).at(-1)!;
  assert.equal(asked.text, 'How did we do?');
  assert.deepEqual(
    asked.quickReplies?.map((reply) => reply.label),
    ['1', '2', '3', '4', '5'],
  );
  await f.visitor.send('4', 'score4');
  state = await f.visitor.state();
  assert.equal(state.status, 'ENDED');
  assert.equal(state.messages.filter((m) => m.bot).at(-1)!.text, 'Thanks');

  const interaction = await f.interaction();
  const [row] = await owner.flowSurveyResponse.findMany({ where: { tenantId: f.tenantId } });
  assert.ok(row);
  assert.equal(row.interactionId, interaction.id);
  assert.equal(row.flowId, f.flowId);
  assert.equal(row.channel, 'WEBCHAT');
  assert.equal(row.kind, 'CSAT');
  assert.equal(row.score, 4);
  assert.equal(row.scoreNormalized, 75);
  assert.match(row.contactKey ?? '', /^[0-9a-f]{64}$/);
  assert.equal(row.nodeFlowId, null);
  assert.equal(row.nodeFlowVersionId, null);

  // the next flow that asks this customer reads when they were asked
  const env = await withTenantDatabaseTransaction(application, f.tenantId, async (tx) =>
    loadSurveyEnvironment(tx, f.tenantId, true, await surveyKeyOf(tx, f.tenantId, interaction.id)),
  );
  assert.equal((env as { surveyAskedAt: string }).surveyAskedAt, row.askedAt.toISOString());

  // another tenant does not see it, and an answer cannot be changed or removed
  const other = await fixture({ open: true });
  assert.equal(
    await withTenantDatabaseTransaction(application, other.tenantId, (tx) =>
      tx.flowSurveyResponse.count({ where: { tenantId: f.tenantId } }),
    ),
    0,
  );
  await assert.rejects(
    withTenantDatabaseTransaction(application, f.tenantId, (tx) =>
      tx.flowSurveyResponse.updateMany({ where: { tenantId: f.tenantId }, data: { score: 5 } }),
    ),
  );
  await assert.rejects(
    withTenantDatabaseTransaction(application, f.tenantId, (tx) =>
      tx.flowSurveyResponse.deleteMany({ where: { tenantId: f.tenantId } }),
    ),
  );
});

test('#1372 6g a chat survey nobody answers is kept as asked, without a score', async () => {
  const f = await fixture({ open: true, document: surveyFlow() });
  await f.visitor.send('hi');
  await f.visitor.send('great service');
  const state = await f.visitor.state();
  assert.equal(state.messages.filter((m) => m.bot).at(-1)!.text, 'No answer');
  const [row] = await owner.flowSurveyResponse.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(row?.score, null);
  assert.equal(row?.scoreNormalized, null);
});

test('#1372 6g without the key secret a chat survey asks nobody and keeps nothing', async () => {
  const f = await fixture({ open: true, document: surveyFlow() });
  const secret = process.env.FLOW_SURVEY_KEY_SECRET;
  delete process.env.FLOW_SURVEY_KEY_SECRET;
  try {
    await f.visitor.send('hi');
  } finally {
    process.env.FLOW_SURVEY_KEY_SECRET = secret;
  }
  const state = await f.visitor.state();
  assert.equal(state.messages.filter((m) => m.bot).at(-1)!.text, 'Skipped');
  assert.equal(await owner.flowSurveyResponse.count({ where: { tenantId: f.tenantId } }), 0);
});
