import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { FlowAuthoring } from './flow-authoring.js';
import { releaseFlowRun } from './flow-chat-host.js';
import { createChatFlowHost } from './flow-chat-wiring.js';
import { FlowError } from './flow-errors.js';
import { WebchatHub } from './webchat-hub.js';
import { WebchatService } from './webchat-service.js';
import { saveWebchatWidget } from './webchat-widget.js';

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

const authoring = new FlowAuthoring(application);

const edge = (from: string, port: string, to: string) => ({
  edgeId: `${from}-${port}`,
  source: { nodeId: from, portId: port },
  target: { nodeId: to },
});

async function rejects(work: Promise<unknown>, code: string) {
  let caught: unknown;
  await assert.rejects(work, (error: unknown) => {
    caught = error;
    return error instanceof FlowError && error.code === code;
  });
  return caught as FlowError;
}

async function fixture() {
  const tenantId = randomUUID();
  const teamId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Sub Co', slug: `sub-${tenantId}`, sipDomain: `${tenantId}.test` },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Chat' } });
  await owner.queue.create({
    data: { id: queueId, tenantId, teamId, name: 'Support', channels: ['WEBCHAT'] },
  });
  const adminId = randomUUID();
  await owner.user.create({
    data: {
      id: adminId,
      tenantId,
      role: 'ADMIN',
      displayName: 'Admin',
      email: `${adminId}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  const agentId = randomUUID();
  await owner.user.create({
    data: {
      id: agentId,
      tenantId,
      teamId,
      role: 'AGENT',
      displayName: 'Agent',
      email: `${agentId}@test.invalid`,
      passwordHash: 'unused',
    },
  });
  await owner.agentStateLog.create({ data: { tenantId, userId: agentId, state: 'AVAILABLE' } });
  return { tenantId, queueId, admin: { tenantId, userId: adminId } };
}

/** verify: greets {{name}}, asks a code, gives back verified = true */
function verifyDoc(greeting = 'Hello'): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    kind: 'SUBFLOW',
    contract: { inputs: [{ key: 'name', required: true }], outputs: [{ key: 'verified' }] },
    variables: [
      { key: 'name', type: 'string' },
      { key: 'code', type: 'string', sensitive: true },
      { key: 'verified', type: 'boolean', defaultValue: false },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'hello', type: 'PLAY', config: { text: { en: `${greeting} {{vars.name}}` } } },
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'TEXT',
          prompt: { en: 'Code?' },
          assign: 'code',
          timeoutSec: 300,
          maxAttempts: 1,
        },
      },
      {
        nodeId: 'mark',
        type: 'SETVAR',
        config: { assignments: [{ var: 'verified', value: { value: true } }] },
      },
      { nodeId: 'back', type: 'END', config: {} },
    ],
    edges: [
      edge('start', 'next', 'hello'),
      edge('hello', 'next', 'ask'),
      edge('ask', 'done', 'mark'),
      edge('ask', 'noMatch', 'back'),
      edge('ask', 'timeout', 'back'),
      edge('mark', 'next', 'back'),
    ],
    settings: { fallbackNodeId: 'back' },
  } as unknown as FlowDocumentV1;
}

/** main: name := Bob → verify → queue (shows `ok` to the Agent) */
function mainDoc(subflowId: string, queueId: string): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'name', type: 'string', defaultValue: 'Bob' },
      { key: 'ok', type: 'boolean', label: 'Verified', showToAgent: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'verify',
        type: 'SUBFLOW',
        config: {
          flowId: subflowId,
          inputs: [{ key: 'name', source: { var: 'name' } }],
          outputs: [{ key: 'verified', var: 'ok' }],
        },
      },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: queueId } } },
      { nodeId: 'bye', type: 'END', config: { text: { en: 'Bye' } } },
    ],
    edges: [
      edge('start', 'next', 'verify'),
      edge('verify', 'done', 'q'),
      edge('q', 'failed', 'bye'),
    ],
    settings: { fallbackNodeId: 'bye' },
  } as unknown as FlowDocumentV1;
}

async function publishedSubflow(f: Awaited<ReturnType<typeof fixture>>, greeting = 'Hello') {
  const subflow = await authoring.create(f.admin, {
    name: `Verify ${randomUUID().slice(0, 6)}`,
    family: 'CHAT',
    kind: 'SUBFLOW',
  });
  await authoring.saveDraft(f.admin, subflow.id, { document: verifyDoc(greeting) });
  await authoring.publish(f.admin, subflow.id, {});
  return subflow;
}

test('#1372 6e a subflow is created, published and offered to callers; it is never bound to an entry point', async () => {
  const f = await fixture();
  const subflow = await authoring.create(f.admin, {
    name: 'Verify',
    family: 'CHAT',
    kind: 'SUBFLOW',
  });
  assert.equal(subflow.kind, 'SUBFLOW');
  const draft = await authoring.version(
    f.admin,
    subflow.id,
    (await authoring.detail(f.admin, subflow.id)).versions[0]!.id,
  );
  assert.deepEqual((draft.document as { contract: unknown }).contract, { inputs: [], outputs: [] });
  // the document must keep the kind of its flow
  await rejects(
    authoring.saveDraft(f.admin, subflow.id, { document: { ...verifyDoc(), kind: 'FLOW' } }),
    'VALIDATION_FAILED',
  );

  // a flow cannot be published while the subflow it calls is not
  const main = await authoring.create(f.admin, { name: 'Main', family: 'CHAT' });
  const saved = await authoring.saveDraft(f.admin, main.id, {
    document: mainDoc(subflow.id, f.queueId),
  });
  assert.ok(
    saved.diagnostics.some((d) => d.code === 'SUBFLOW_UNAVAILABLE' && d.nodeId === 'verify'),
  );
  await rejects(authoring.publish(f.admin, main.id, {}), 'NOT_PUBLISHABLE');

  await authoring.saveDraft(f.admin, subflow.id, { document: verifyDoc() });
  await authoring.publish(f.admin, subflow.id, {});
  const options = await authoring.options(f.admin);
  assert.deepEqual(options.subflows, [
    {
      id: subflow.id,
      name: 'Verify',
      family: 'CHAT',
      contract: {
        inputs: [{ key: 'name', type: 'string', required: true, sensitive: false }],
        outputs: [{ key: 'verified', type: 'boolean', sensitive: false }],
      },
    },
  ]);
  await authoring.publish(f.admin, main.id, {});
  const listed = await authoring.list(f.admin);
  assert.deepEqual(listed.flows.find((flow) => flow.id === subflow.id)?.callers, [
    { id: main.id, name: 'Main' },
  ]);

  const widget = await saveWebchatWidget(
    application,
    f.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: f.queueId,
      allowedOrigins: ['https://shop.test/'],
      greetingTh: 'th',
      greetingEn: 'en',
      maxChatsPerAgent: 2,
      idleTimeoutSec: 600,
    },
    'test',
  );
  await rejects(
    authoring.bindEntry(f.admin, 'WEBCHAT_WIDGET', widget.widget.id!, {
      flowId: subflow.id,
      expectedRevision: 1,
    }),
    'SUBFLOW_NOT_BINDABLE',
  );
  // the database keeps the kind as created
  await assert.rejects(
    owner.flow.update({
      where: { tenantId_id: { tenantId: f.tenantId, id: subflow.id } },
      data: { kind: 'FLOW' },
    }),
    /FLOW_KIND_FIXED/,
  );
});

test('#1372 6e a subflow version that would break a published caller is refused; recursion is refused', async () => {
  const f = await fixture();
  const subflow = await publishedSubflow(f);
  const main = await authoring.create(f.admin, {
    name: 'Main',
    family: 'CHAT',
    document: mainDoc(subflow.id, f.queueId),
  });
  await authoring.publish(f.admin, main.id, {});

  // dropping the output the caller reads
  const live = await authoring.detail(f.admin, subflow.id);
  await authoring.createDraft(f.admin, subflow.id, { fromVersionId: live.versions[0]!.id });
  const breaking = {
    ...verifyDoc(),
    contract: { inputs: [{ key: 'name', required: true }], outputs: [] },
  };
  await authoring.saveDraft(f.admin, subflow.id, { document: breaking });
  const refused = await rejects(authoring.publish(f.admin, subflow.id, {}), 'NOT_PUBLISHABLE');
  assert.ok(
    refused.detail.diagnostics?.some(
      (d) => d.code === 'SUBFLOW_CONTRACT' && d.path === `callers.${main.id}`,
    ),
  );
  // a change the caller can live with is published
  await authoring.saveDraft(f.admin, subflow.id, { document: verifyDoc('Hi') });
  await authoring.publish(f.admin, subflow.id, {});

  // the subflow may not call back a flow on the way to it
  const caller = await authoring.create(f.admin, {
    name: 'Outer',
    family: 'CHAT',
    kind: 'SUBFLOW',
    document: {
      ...mainDoc(subflow.id, f.queueId),
      kind: 'SUBFLOW',
      contract: { inputs: [], outputs: [] },
    },
  });
  await authoring.publish(f.admin, caller.id, {});
  const looping = verifyDoc();
  const loop = {
    ...looping,
    nodes: [
      ...looping.nodes.slice(0, 3),
      { nodeId: 'again', type: 'SUBFLOW', config: { flowId: caller.id } },
      { nodeId: 'back', type: 'END', config: {} },
    ],
    edges: [
      ...looping.edges.filter((e) => e.source.nodeId !== 'mark'),
      edge('mark', 'next', 'again'),
      edge('again', 'done', 'back'),
    ],
  };
  const current = await authoring.detail(f.admin, subflow.id);
  await authoring.createDraft(f.admin, subflow.id, { fromVersionId: current.versions[0]!.id });
  const saved = await authoring.saveDraft(f.admin, subflow.id, { document: loop });
  assert.ok(saved.diagnostics.some((d) => d.code === 'SUBFLOW_RECURSION' && d.nodeId === 'again'));
  await rejects(authoring.publish(f.admin, subflow.id, {}), 'NOT_PUBLISHABLE');
});

test('#1372 6e a chat runs the subflow and keeps its version when a new one is published', async () => {
  const f = await fixture();
  const subflow = await publishedSubflow(f);
  const main = await authoring.create(f.admin, {
    name: 'Main',
    family: 'CHAT',
    document: mainDoc(subflow.id, f.queueId),
  });
  await authoring.publish(f.admin, main.id, {});
  const saved = await saveWebchatWidget(
    application,
    f.admin,
    {
      expectedRevision: 0,
      enabled: true,
      queueId: f.queueId,
      allowedOrigins: ['https://shop.test/'],
      greetingTh: 'th',
      greetingEn: 'en',
      maxChatsPerAgent: 2,
      idleTimeoutSec: 600,
    },
    'test',
  );
  const widgetId = saved.widget.id!;
  await authoring.bindEntry(f.admin, 'WEBCHAT_WIDGET', widgetId, {
    flowId: main.id,
    expectedRevision: 1,
  });
  const service = new WebchatService(application, new WebchatHub(), {
    now: () => new Date(),
    flows: createChatFlowHost(() => new Date()),
  });
  const visitor = async () => {
    const session = await service.startSession(f.tenantId, widgetId, {
      origin: 'https://shop.test',
      locale: 'en',
    });
    const send = async (text: string) => {
      await service.visitorSend(f.tenantId, session.sessionId, session.token, {
        clientMessageId: randomUUID(),
        text,
      });
      await service.settled();
    };
    const bot = async () =>
      (await service.sessionState(f.tenantId, session.sessionId, session.token)).messages
        .filter((m) => m.bot)
        .map((m) => m.text);
    const interaction = () =>
      owner.interaction.findFirstOrThrow({
        where: {
          tenantId: f.tenantId,
          metadata: { path: ['webchat', 'sessionId'], equals: session.sessionId },
        },
      });
    return { send, bot, interaction };
  };

  const first = await visitor();
  await first.send('hi');
  assert.deepEqual(await first.bot(), ['Hello Bob', 'Code?']);
  const run = await owner.flowRun.findFirstOrThrow({
    where: { tenantId: f.tenantId, interactionId: (await first.interaction()).id },
  });
  const pins = (run.state as { pins?: Record<string, string> }).pins;
  assert.ok(pins?.[subflow.id], 'the run keeps the subflow version it started with');

  // a new version of the subflow: the chat under way keeps its own, a new chat takes the new one
  const live = await authoring.detail(f.admin, subflow.id);
  await authoring.createDraft(f.admin, subflow.id, { fromVersionId: live.versions[0]!.id });
  await authoring.saveDraft(f.admin, subflow.id, { document: verifyDoc('Welcome') });
  await authoring.publish(f.admin, subflow.id, {});
  const second = await visitor();
  await second.send('hi');
  assert.deepEqual(await second.bot(), ['Welcome Bob', 'Code?']);

  await first.send('1234');
  const handed = await first.interaction();
  assert.equal(handed.queueId, f.queueId);
  const flow = (handed.metadata as { flow: { attached: { variables: unknown[] } } }).flow;
  assert.deepEqual(flow.attached.variables, [{ key: 'ok', label: 'Verified', value: true }]);
  const ended = await owner.flowRun.findFirstOrThrow({ where: { id: run.id } });
  assert.equal(ended.outcome, 'QUEUED');
  const state = ended.state as {
    vars: Record<string, unknown>;
    trace: { nodeId: string; flowId?: string; value?: unknown }[];
  };
  assert.deepEqual(state.vars, { name: 'Bob', ok: true });
  assert.ok(state.trace.some((entry) => entry.flowId === subflow.id && entry.nodeId === 'ask'));
  // the run results name the subflow its steps belong to
  const detail = await authoring.run(f.admin, main.id, run.id);
  assert.deepEqual(detail.subflows, [
    { id: subflow.id, name: (await authoring.detail(f.admin, subflow.id)).flow.name },
  ]);

  // a chat dropped while inside the subflow keeps none of the values of either flow
  const third = await visitor();
  await third.send('hi');
  const dropped = (await third.interaction()).id;
  const inside = await owner.flowRun.findFirstOrThrow({
    where: { tenantId: f.tenantId, interactionId: dropped },
  });
  assert.equal((inside.state as { frames?: unknown[] }).frames?.length, 1);
  await owner.$transaction((tx) =>
    releaseFlowRun(tx, f.tenantId, dropped, 'FLOWS_OFF', new Date()),
  );
  const released = (await owner.flowRun.findFirstOrThrow({ where: { id: inside.id } })).state as {
    vars: object;
    frames?: unknown;
  };
  assert.deepEqual(released.vars, {});
  assert.equal(released.frames, undefined);
});
