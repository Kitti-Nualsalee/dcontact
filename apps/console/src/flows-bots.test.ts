import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, sampleSimulatorScript, type FlowDocumentV1 } from '@d-contact/flow-engine';
import {
  canAnswer,
  simAnswer,
  simBotAnswer,
  simCallAnswer,
  simStart,
  simTimeout,
  simTrail,
  simVariables,
  type SimParticipant,
  type SimSettings,
} from './flows/simulator.js';
import { nodeSummary, portLabel } from './flows/labels.js';
import { withVariable } from './flows/exchange.js';
import { defaultNode, paletteFor } from './flows/model.js';

const BOT = '88888888-8888-4888-8888-000000000011';
const CONNECTION = '88888888-8888-4888-8888-000000000001';
const QUEUE = '11111111-1111-4111-8111-111111111111';
const AT = '2026-12-14T03:00:00Z';

const botFlow: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [{ key: 'intent', type: 'string' }],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [
    {
      nodeId: 'bot',
      type: 'BOT',
      config: {
        participantId: BOT,
        outputs: [{ name: 'intent', var: 'intent' }],
        turnTimeoutSec: 20,
        idleTimeoutSec: 300,
        sessionTimeoutSec: 1800,
        maxTurns: 10,
      },
    },
    { nodeId: 'queue', type: 'QUEUE', config: { queue: { value: QUEUE } } },
    { nodeId: 'done', type: 'END', config: {} },
    { nodeId: 'sorry', type: 'END', config: { text: { en: 'Sorry', th: 'Sorry' } } },
  ],
  edges: [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'bot' } },
    { edgeId: 'e2', source: { nodeId: 'bot', portId: 'resolved' }, target: { nodeId: 'done' } },
    { edgeId: 'e3', source: { nodeId: 'bot', portId: 'handoff' }, target: { nodeId: 'queue' } },
    { edgeId: 'e4', source: { nodeId: 'bot', portId: 'failed' }, target: { nodeId: 'sorry' } },
    { edgeId: 'e5', source: { nodeId: 'bot', portId: 'timeout' }, target: { nodeId: 'sorry' } },
    { edgeId: 'e6', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'sorry' } },
  ],
  settings: { fallbackNodeId: 'sorry' },
};

const apiFlow: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [
    { key: 'orderId', type: 'string' },
    { key: 'status', type: 'string' },
  ],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [
    {
      nodeId: 'ask',
      type: 'COLLECT',
      config: {
        mode: 'TEXT',
        prompt: { en: 'Order number?', th: 'Order number?' },
        assign: 'orderId',
        timeoutSec: 300,
        maxAttempts: 1,
      },
    },
    {
      nodeId: 'lookup',
      type: 'API',
      config: {
        connectionId: CONNECTION,
        method: 'GET',
        path: '/orders/{{vars.orderId}}',
        timeoutMs: 2000,
        retries: 1,
        results: [{ path: 'data.status', var: 'status' }],
      },
    },
    { nodeId: 'tell', type: 'PLAY', config: { text: { en: 'It is {{vars.status}}' } } },
    { nodeId: 'end', type: 'END', config: {} },
  ],
  edges: [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'ask' } },
    { edgeId: 'e2', source: { nodeId: 'ask', portId: 'done' }, target: { nodeId: 'lookup' } },
    { edgeId: 'e3', source: { nodeId: 'ask', portId: 'noMatch' }, target: { nodeId: 'end' } },
    { edgeId: 'e4', source: { nodeId: 'ask', portId: 'timeout' }, target: { nodeId: 'end' } },
    { edgeId: 'e5', source: { nodeId: 'lookup', portId: 'success' }, target: { nodeId: 'tell' } },
    { edgeId: 'e6', source: { nodeId: 'lookup', portId: 'failed' }, target: { nodeId: 'end' } },
    { edgeId: 'e7', source: { nodeId: 'tell', portId: 'next' }, target: { nodeId: 'end' } },
  ],
  settings: { fallbackNodeId: 'end' },
};

const settings = (participant?: SimParticipant): SimSettings => ({
  language: 'en',
  channel: 'WEBCHAT',
  entryPointId: 'entry-1',
  customerName: 'Test customer',
  at: new Date(AT),
  queueStatus: {},
  ...(participant ? { participants: { [BOT]: participant } } : {}),
});

const practiceBot: SimParticipant = {
  name: 'Practice bot',
  kind: 'SIMULATOR',
  enabled: true,
  script: sampleSimulatorScript(),
};

test('#1331 4d: a practice bot answers by itself and its handoff reaches the queue', () => {
  const started = simStart(botFlow, settings(practiceBot), []);
  assert.ok(started.ok);
  let session = started.session;
  const greeting = session.lines.at(-1);
  assert.ok(greeting?.kind === 'bot');
  assert.equal(greeting.participant, 'Practice bot');
  assert.equal(greeting.quickReplies.length, 2);
  assert.ok(canAnswer(session));
  session = simAnswer(session, 'Talk to a person');
  assert.equal(session.enqueue?.queueId, QUEUE);
  assert.deepEqual(session.run.handoff, {
    reason: 'simulator',
    summary: 'Customer asked for a person.',
  });
  assert.equal(simVariables(session).find((v) => v.key === 'intent')?.value, 'agent');
  assert.ok(simTrail(session).taken.has('bot:handoff'));
});

test('#1331 4d: the customer staying silent with a bot takes the timeout exit', () => {
  const started = simStart(botFlow, settings(practiceBot), []);
  assert.ok(started.ok);
  const session = simTimeout(started.session);
  assert.equal(session.run.outcome?.kind, 'ENDED');
  assert.ok(simTrail(session).taken.has('bot:timeout'));
});

test('#1331 4d: a practice bot that is off is unavailable', () => {
  const started = simStart(botFlow, settings({ ...practiceBot, enabled: false }), []);
  assert.ok(started.ok);
  assert.ok(started.session.lines.some((line) => line.kind === 'botUnavailable'));
  assert.ok(simTrail(started.session).taken.has('bot:failed'));
});

test('#1331 4d: the tester answers for an outside bot', () => {
  const outside: SimParticipant = {
    name: 'Billing assistant',
    kind: 'EXTERNAL_HTTP',
    enabled: true,
    script: null,
  };
  const started = simStart(botFlow, settings(outside), []);
  assert.ok(started.ok);
  let session = started.session;
  assert.equal(session.botRequest?.event, 'start');
  assert.equal(session.lines.at(-1)?.kind, 'botTurn');
  assert.equal(canAnswer(session), false);
  session = simBotAnswer(session, { status: 'continue', text: 'How can I help?' });
  assert.equal(session.botRequest, null);
  assert.ok(canAnswer(session));
  session = simAnswer(session, 'Refund please');
  assert.equal(session.botRequest?.text, 'Refund please');
  session = simBotAnswer(session, { status: 'resolved', text: 'Done.' });
  assert.equal(session.run.outcome?.kind, 'ENDED');
  assert.ok(simTrail(session).taken.has('bot:resolved'));
});

test('#1331 4d: an outside bot that never answers takes the timeout exit', () => {
  const started = simStart(botFlow, settings(), []);
  assert.ok(started.ok);
  const session = simBotAnswer(started.session, { status: 'noAnswer' });
  assert.ok(session.lines.some((line) => line.kind === 'botNoAnswer'));
  assert.ok(simTrail(session).taken.has('bot:timeout'));
});

test('#1331 4d: an API step reads the answer the tester gives, or fails', () => {
  const started = simStart(apiFlow, settings(), []);
  assert.ok(started.ok);
  const asked = simAnswer(started.session, 'A-17');
  assert.equal(asked.call?.path, '/orders/A-17');
  const answered = simCallAnswer(asked, { ok: true, body: { data: { status: 'shipped' } } });
  assert.equal(simVariables(answered).find((v) => v.key === 'status')?.value, 'shipped');
  assert.ok(answered.lines.some((line) => line.kind === 'bot' && line.text === 'It is shipped'));
  const failed = simCallAnswer(asked, { ok: false });
  assert.ok(simTrail(failed).taken.has('lookup:failed'));
});

test('#1331 4d: BOT and API steps have their own exit names and summaries', () => {
  const t = ((key: string, options?: { count?: number }) =>
    options?.count === undefined ? key : `${key}:${options.count}`) as never;
  const bot = botFlow.nodes[0]!;
  const api = apiFlow.nodes[1]!;
  assert.equal(portLabel(t, bot, 'failed', 'en'), 'port.bot.failed');
  assert.equal(portLabel(t, api, 'success', 'en'), 'port.api.success');
  assert.equal(nodeSummary(t, bot, 'en'), 'nodeSummary.bot:10');
  assert.equal(nodeSummary(t, api, 'en'), 'GET /orders/{{vars.orderId}}');
});

test('#1365 5c: a voice Bot step sums up its call length, not turns', () => {
  const t = ((key: string, options?: { minutes?: number }) =>
    `${key}:${options?.minutes}`) as never;
  const bot = voiceBotFlow.nodes.find((node) => node.type === 'BOT')!;
  assert.equal(nodeSummary(t, bot, 'en'), 'nodeSummary.botVoice:10');
});

test('#1331 4d: choosing another variable drops the permission to send a sensitive one', () => {
  const allowed = { name: 'phone', var: 'phone', allowSensitive: true };
  assert.deepEqual(withVariable(allowed, 'otherPhone'), { name: 'phone', var: 'otherPhone' });
  assert.equal(withVariable(allowed, 'phone'), allowed);
});

test('#1331 4d: a bot step whose failed exit loops back stops at the step limit, not in the trial', () => {
  const looping: FlowDocumentV1 = {
    ...botFlow,
    edges: botFlow.edges.map((edge) =>
      edge.source.nodeId === 'bot' && edge.source.portId === 'failed'
        ? { ...edge, target: { nodeId: 'bot' } }
        : edge,
    ),
  };
  const started = simStart(looping, settings({ ...practiceBot, enabled: false }), []);
  assert.ok(started.ok);
  assert.equal(started.session.practiceTurn, null);
  assert.equal(started.session.run.outcome?.kind, 'FAILED');
});

test('#1331 4d: the trial refuses what the server refuses: an unknown bot, a bot or call behind an endpoint that is off', () => {
  const unknown = simStart(botFlow, { ...settings(), participants: {} }, []);
  assert.ok(unknown.ok);
  assert.ok(simTrail(unknown.session).taken.has('bot:failed'));
  const behindOff = simStart(
    botFlow,
    settings({
      name: 'Outside',
      kind: 'EXTERNAL_HTTP',
      enabled: true,
      usable: false,
      script: null,
    }),
    [],
  );
  assert.ok(behindOff.ok);
  assert.equal(behindOff.session.botRequest, null);
  assert.ok(simTrail(behindOff.session).taken.has('bot:failed'));
  const started = simStart(
    apiFlow,
    { ...settings(), connections: { [CONNECTION]: { enabled: false } } },
    [],
  );
  assert.ok(started.ok);
  const asked = simAnswer(started.session, 'A-17');
  assert.equal(asked.call, null);
  assert.ok(asked.lines.some((line) => line.kind === 'callRefused'));
  assert.ok(simTrail(asked).taken.has('lookup:failed'));
});

/** #1365 a voice flow that hands the call to a voice bot */
const voiceBotFlow: FlowDocumentV1 = {
  ...botFlow,
  family: 'VOICE',
  nodes: botFlow.nodes.map((node) =>
    node.type === 'BOT'
      ? {
          ...node,
          config: {
            participantId: BOT,
            outputs: node.config.outputs,
            turnTimeoutSec: 20,
            sessionTimeoutSec: 600,
          },
        }
      : node.type === 'END' && node.nodeId === 'sorry'
        ? { ...node, config: {} }
        : node.type === 'QUEUE'
          ? { ...node, config: { ...node.config, waiting: { maxWaitSec: 600 } } }
          : node,
  ),
};

const voiceSettings = (participant: SimParticipant): SimSettings => ({
  ...settings(participant),
  channel: 'VOICE',
  customerName: '',
  callerNumber: '0812345678',
});

test('a voice flow offers the Bot step, which starts as a voice bot with no turns', () => {
  assert.ok(paletteFor('VOICE').advanced.includes('BOT'));
  const node = defaultNode('BOT', 'b1', undefined, 'VOICE');
  assert.deepEqual(node.config, { participantId: '', turnTimeoutSec: 20, sessionTimeoutSec: 600 });
  assert.ok('maxTurns' in defaultNode('BOT', 'b2').config, 'a chat bot keeps its turns');
});

test('the trial of a voice flow asks for the voice bot report only, and follows it', () => {
  const voiceBot: SimParticipant = {
    name: 'Phone assistant',
    kind: 'VOICE_SIP',
    enabled: true,
    usable: true,
    script: null,
  };
  const started = simStart(voiceBotFlow, voiceSettings(voiceBot), []);
  assert.ok(started.ok, JSON.stringify(compileFlow(voiceBotFlow).diagnostics));
  const { session } = started as Extract<typeof started, { ok: true }>;
  assert.ok(session.botRequest, 'the tester answers for the bot');
  assert.equal(canAnswer(session), false, 'nobody types in a call');
  const resolved = simBotAnswer(session, { status: 'resolved', text: '' });
  assert.equal(resolved.run.outcome?.kind, 'ENDED');
  const unavailable = simBotAnswer(session, { status: 'unavailable' });
  assert.ok(simTrail(unavailable).taken.has('bot:failed'));
});
