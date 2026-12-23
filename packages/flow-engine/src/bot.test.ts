import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import {
  MASKED,
  attachedData,
  maskSensitive,
  nextWakeAt,
  startRun,
  step,
  type FlowEffect,
  type FlowRunState,
} from './engine.js';
import { SUPPORT_QUEUE, mutable } from './fixtures.js';
import type { ParticipantReplyV1 } from './participant.js';

const PARTICIPANT = '55555555-5555-4555-8555-555555555555';
const CONNECTION = '66666666-6666-4666-8666-666666666666';
const NOW = new Date('2026-12-18T03:00:00.000Z');
const env = (seconds = 0) => ({ now: new Date(NOW.getTime() + seconds * 1000) });

/** greet → bot → resolved: END / handoff: queue / failed + timeout: queue */
function botFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'intent', type: 'string', showToAgent: true },
      { key: 'score', type: 'number' },
      { key: 'idCard', type: 'string', sensitive: true },
      { key: 'orderStatus', type: 'string' },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'bot',
        type: 'BOT',
        config: {
          participantId: PARTICIPANT,
          inputs: [{ name: 'customerIntent', var: 'intent' }],
          outputs: [
            { name: 'intent', var: 'intent' },
            { name: 'score', var: 'score' },
          ],
          turnTimeoutSec: 20,
          idleTimeoutSec: 300,
          sessionTimeoutSec: 900,
          maxTurns: 3,
        },
      },
      { nodeId: 'done', type: 'END', config: { text: { en: 'Bye' } } },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: SUPPORT_QUEUE } } },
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

function compile(doc: unknown): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

function codes(doc: unknown): string[] {
  return compileFlow(doc).diagnostics.map((d) => d.code);
}

function begin(compiled = compile(botFlow())) {
  return startRun(
    compiled,
    { language: 'en', system: { channel: 'WEBCHAT', entryPointId: 'w1', customerName: 'Ann' } },
    env(),
  );
}

function send(effects: readonly FlowEffect[]) {
  const found = effects.filter((e) => e.type === 'participant.send');
  return found as Extract<FlowEffect, { type: 'participant.send' }>[];
}

function reply(run: FlowRunState, partial: Partial<ParticipantReplyV1>): ParticipantReplyV1 {
  const wait = run.wait as { turn: number };
  return { sessionId: 's', turn: wait.turn, status: 'continue', messages: [], ...partial };
}

function token(run: FlowRunState): string {
  return (run.wait as { token: string }).token;
}

test('BOT and API compile and list what the host must find', () => {
  const compiled = compile(botFlow());
  assert.deepEqual(compiled.references.participantIds, [PARTICIPANT]);
});

test('BOT refuses a sensitive input unless it is allowed one by one', () => {
  const doc = mutable(botFlow());
  (doc.nodes[0]!.config as { inputs: unknown[] }).inputs = [{ name: 'id', var: 'idCard' }];
  assert.ok(codes(doc).includes('SENSITIVE_NOT_ALLOWED'));
  (doc.nodes[0]!.config as { inputs: unknown[] }).inputs = [
    { name: 'id', var: 'idCard', allowSensitive: true },
  ];
  assert.equal(compileFlow(doc).ok, true);
});

test('BOT checks its limits and its ports', () => {
  const doc = mutable(botFlow());
  Object.assign(doc.nodes[0]!.config, { turnTimeoutSec: 0, maxTurns: 99 });
  const found = compileFlow(doc).diagnostics.filter((d) => d.code === 'CONFIG_INVALID');
  assert.equal(found.length, 2);
  const unwired = mutable(botFlow());
  unwired.edges = unwired.edges.filter((edge) => edge.edgeId !== 'e5');
  assert.ok(codes(unwired).includes('PORT_UNCONNECTED'));
});

test('API is not available in a voice flow', () => {
  const doc = mutable(voiceBotFlow());
  (doc.nodes as unknown[]).push({
    nodeId: 'call',
    type: 'API',
    config: { connectionId: CONNECTION, method: 'GET', timeoutMs: 2000, retries: 0 },
  });
  const found = compileFlow(doc).diagnostics.filter((d) => d.code === 'NODE_TYPE_NOT_IN_FAMILY');
  assert.deepEqual(
    found.map((d) => d.nodeId),
    ['call'],
  );
});

/** #1365: a voice flow hands the call to a voice bot, then hangs up on every exit */
function voiceBotFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [{ key: 'intent', type: 'string' }],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'bot',
        type: 'BOT',
        config: {
          participantId: PARTICIPANT,
          inputs: [{ name: 'customerIntent', var: 'intent' }],
          outputs: [{ name: 'intent', var: 'intent' }],
          turnTimeoutSec: 10,
          sessionTimeoutSec: 600,
        },
      },
      { nodeId: 'bye', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e-start', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'bot' } },
      ...['resolved', 'handoff', 'failed', 'timeout'].map((portId) => ({
        edgeId: `e-${portId}`,
        source: { nodeId: 'bot', portId },
        target: { nodeId: 'bye' },
      })),
    ],
    settings: { fallbackNodeId: 'bye' },
  };
}

function beginVoice(compiled = compile(voiceBotFlow())) {
  return startRun(
    compiled,
    {
      language: 'th',
      system: {
        channel: 'VOICE',
        entryPointId: 'd1',
        callerNumber: '0811111111',
        dialedNumber: '021000011',
      },
    },
    env(),
  );
}

test('a voice BOT has no turns: idle time and turn count are refused, the session is at most 15 minutes', () => {
  assert.deepEqual(compile(voiceBotFlow()).references.participantIds, [PARTICIPANT]);
  const turns = mutable(voiceBotFlow());
  Object.assign(turns.nodes[0]!.config, { idleTimeoutSec: 60, maxTurns: 3 });
  const refused = compileFlow(turns).diagnostics.filter((d) => d.code === 'CONFIG_INVALID');
  assert.deepEqual(
    refused.map((d) => d.path),
    ['nodes[0].config.idleTimeoutSec', 'nodes[0].config.maxTurns'],
  );
  const long = mutable(voiceBotFlow());
  Object.assign(long.nodes[0]!.config, { sessionTimeoutSec: 901 });
  assert.ok(codes(long).includes('CONFIG_INVALID'));
  // a chat BOT still needs both
  const chat = mutable(botFlow());
  delete (chat.nodes[0]!.config as { maxTurns?: number }).maxTurns;
  assert.ok(codes(chat).includes('CONFIG_INVALID'));
});

test('a voice BOT sends start and waits for the bot until the session limit', () => {
  const { run, effects } = beginVoice();
  const [start] = send(effects);
  assert.equal(start?.event, 'start');
  assert.deepEqual(start?.inputs, { customerIntent: null });
  assert.equal(start?.deadlineMs, 10_000);
  assert.equal(run.wait?.kind, 'PARTICIPANT');
  assert.deepEqual(nextWakeAt(run), new Date(NOW.getTime() + 600_000));
});

test('a voice bot that took the call keeps it until its report; messages are not written', () => {
  const compiled = compile(voiceBotFlow());
  const first = beginVoice(compiled);
  const took = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, { messages: [{ type: 'text', text: 'Hello' }] }),
    },
    env(3),
  );
  assert.equal(took.ignored, false);
  assert.deepEqual(took.effects, []);
  assert.equal((took.run.wait as { phase: string }).phase, 'PARTICIPANT');
  assert.equal(token(took.run), token(first.run));
  assert.deepEqual(nextWakeAt(took.run), new Date(NOW.getTime() + 600_000));

  const done = step(
    compiled,
    took.run,
    {
      type: 'participant.reply',
      token: token(took.run),
      reply: reply(took.run, {
        status: 'resolved',
        messages: [{ type: 'text', text: 'Bye' }],
        outputs: { intent: 'order' },
      }),
    },
    env(90),
  );
  assert.equal(
    done.effects.some((e) => e.type === 'message'),
    false,
  );
  assert.equal(done.run.vars.intent, 'order');
  assert.equal(done.run.outcome?.kind, 'ENDED');
  assert.ok(done.run.trace.some((t) => t.note === 'messages-ignored'));
});

test('a voice bot past the session limit is told to end and the flow leaves by timeout', () => {
  const compiled = compile(voiceBotFlow());
  const first = beginVoice(compiled);
  const late = step(compiled, first.run, { type: 'timer', token: token(first.run) }, env(600));
  const [end] = send(late.effects);
  assert.equal(end?.event, 'end');
  assert.equal(end?.reason, 'TIMEOUT');
  assert.ok(late.run.trace.some((t) => t.note === 'session-timeout'));
});

test('a caller who hangs up on a voice bot ends the session', () => {
  const compiled = compile(voiceBotFlow());
  const first = beginVoice(compiled);
  const left = step(compiled, first.run, { type: 'abandon' }, env(30));
  const [end] = send(left.effects);
  assert.equal(end?.reason, 'CUSTOMER_LEFT');
  assert.equal(left.run.outcome?.kind, 'ABANDONED');
});

test('a loop through BOT is allowed: the participant and the customer are waited for', () => {
  const doc = mutable(botFlow());
  doc.edges = doc.edges.map((edge) =>
    edge.edgeId === 'e4' ? { ...edge, target: { nodeId: 'bot' } } : edge,
  );
  assert.equal(compileFlow(doc).ok, true);
});

test('starting a BOT sends start with the listed inputs and waits for the participant', () => {
  const { run, effects } = begin();
  const [start] = send(effects);
  assert.equal(start?.event, 'start');
  assert.equal(start?.turn, 1);
  assert.deepEqual(start?.inputs, { customerIntent: null });
  assert.equal(start?.deadlineMs, 20_000);
  assert.equal(run.wait?.kind, 'PARTICIPANT');
  assert.deepEqual(nextWakeAt(run), new Date(NOW.getTime() + 20_000));
});

test('a continuing reply is written as BOT messages and the flow waits for the customer', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const answered = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, {
        messages: [
          { type: 'text', text: 'Hi' },
          { type: 'quickReplies', text: 'Pick one', options: ['Order', 'Person'] },
        ],
      }),
    },
    env(2),
  );
  assert.deepEqual(answered.effects, [
    { type: 'message', text: 'Hi', sender: 'BOT' },
    {
      type: 'message',
      text: 'Pick one',
      sender: 'BOT',
      quickReplies: [
        { optionId: 'bot1', label: 'Order' },
        { optionId: 'bot2', label: 'Person' },
      ],
    },
  ]);
  assert.equal((answered.run.wait as { phase: string }).phase, 'CUSTOMER');
  assert.deepEqual(nextWakeAt(answered.run), new Date(NOW.getTime() + 302_000));

  const said = step(
    compiled,
    answered.run,
    { type: 'input', inputId: 'm1', text: ' Order ' },
    env(5),
  );
  const [message] = send(said.effects);
  assert.equal(message?.event, 'message');
  assert.equal(message?.turn, 2);
  assert.equal(message?.text, 'Order');
  assert.equal(message?.sessionKey, (first.run.wait as { sessionKey: string }).sessionKey);
});

test('resolved takes the declared outputs whose type matches and leaves by resolved', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const done = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, {
        status: 'resolved',
        messages: [{ type: 'text', text: 'Sorted' }],
        outputs: { intent: 'billing', score: 'high', other: 1 },
      }),
    },
    env(1),
  );
  assert.equal(done.run.status, 'ENDED');
  assert.equal(done.run.vars.intent, 'billing');
  assert.equal(done.run.vars.score, null, 'a value of the wrong type is not taken');
  assert.ok(done.run.trace.some((entry) => entry.note === 'output-type:score'));
  assert.deepEqual(
    done.effects.map((e) => e.type),
    ['message', 'message', 'close'],
  );
});

test('handoff keeps the summary for the agent and goes to the queue', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const handed = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, {
        status: 'handoff',
        messages: [],
        handoff: { reason: 'customer_request', summary: 'Wants a refund for order A1' },
      }),
    },
    env(1),
  );
  const enqueue = handed.effects.find((e) => e.type === 'enqueue') as Extract<
    FlowEffect,
    { type: 'enqueue' }
  >;
  assert.deepEqual(enqueue.attached.handoff, {
    reason: 'customer_request',
    summary: 'Wants a refund for order A1',
  });
  assert.deepEqual(attachedData(compiled, handed.run).handoff, enqueue.attached.handoff);
});

test('messages typed while the participant answers are sent together on the next turn', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  let run = step(compiled, first.run, { type: 'input', inputId: 'm1', text: 'one' }, env(1)).run;
  run = step(compiled, run, { type: 'input', inputId: 'm2', text: 'two' }, env(1)).run;
  assert.deepEqual((run.wait as { pending?: readonly string[] }).pending, ['one', 'two']);
  const next = step(
    compiled,
    run,
    {
      type: 'participant.reply',
      token: token(run),
      reply: reply(run, { messages: [{ type: 'text', text: 'Hello' }] }),
    },
    env(2),
  );
  const [message] = send(next.effects);
  assert.equal(message?.text, 'one\ntwo');
  assert.equal((next.run.wait as { phase: string }).phase, 'PARTICIPANT');
});

test('a reply to an old token or another turn is ignored', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const stale = step(
    compiled,
    first.run,
    { type: 'participant.reply', token: 'old', reply: reply(first.run, {}) },
    env(1),
  );
  assert.equal(stale.ignored, true);
  const wrongTurn = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: { ...reply(first.run, { messages: [{ type: 'text', text: 'x' }] }), turn: 7 },
    },
    env(1),
  );
  assert.equal(wrongTurn.ignored, true);
});

test('a participant that does not answer in time ends the session and leaves by timeout', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const early = step(compiled, first.run, { type: 'timer', token: token(first.run) }, env(10));
  assert.equal(early.ignored, true);
  const late = step(compiled, first.run, { type: 'timer', token: token(first.run) }, env(21));
  const [end] = send(late.effects);
  assert.equal(end?.event, 'end');
  assert.equal(end?.reason, 'TIMEOUT');
  assert.equal(end?.token, null);
  assert.ok(late.run.trace.some((entry) => entry.note === 'participant-timeout'));
  assert.equal(
    late.effects.some((e) => e.type === 'enqueue'),
    true,
  );
});

test('the session limit wins over a longer customer wait', () => {
  const doc = mutable(botFlow());
  Object.assign(doc.nodes[0]!.config, { sessionTimeoutSec: 60, idleTimeoutSec: 600 });
  const compiled = compile(doc);
  const first = begin(compiled);
  const answered = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, { messages: [{ type: 'text', text: 'Hi' }] }),
    },
    env(1),
  );
  assert.deepEqual(nextWakeAt(answered.run), new Date(NOW.getTime() + 60_000));
  const late = step(compiled, answered.run, { type: 'timer', token: token(answered.run) }, env(60));
  assert.ok(late.run.trace.some((entry) => entry.note === 'session-timeout'));
});

test('the turn limit takes the conversation back by timeout', () => {
  const doc = mutable(botFlow());
  Object.assign(doc.nodes[0]!.config, { maxTurns: 1 });
  const compiled = compile(doc);
  const first = begin(compiled);
  const answered = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, { messages: [{ type: 'text', text: 'Hi' }] }),
    },
    env(1),
  );
  const said = step(compiled, answered.run, { type: 'input', inputId: 'm1', text: 'more' }, env(2));
  const [end] = send(said.effects);
  assert.equal(end?.reason, 'MAX_TURNS');
  assert.ok(said.run.trace.some((entry) => entry.note === 'max-turns'));
});

test('an error from the participant leaves by failed', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const failed = step(
    compiled,
    first.run,
    { type: 'participant.error', token: token(first.run), error: 'INVALID_REPLY' },
    env(1),
  );
  assert.ok(failed.run.trace.some((entry) => entry.note === 'participant-error:INVALID_REPLY'));
  assert.equal(
    failed.effects.some((e) => e.type === 'enqueue'),
    true,
  );
});

test('a participant that never answered before its endpoint timed out leaves by timeout', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const late = step(
    compiled,
    first.run,
    { type: 'participant.error', token: token(first.run), error: 'TIMEOUT' },
    env(5),
  );
  const [end] = send(late.effects);
  assert.equal(end?.event, 'end');
  assert.equal(end?.reason, 'TIMEOUT');
  assert.ok(late.run.trace.some((entry) => entry.note === 'participant-timeout'));
  assert.ok(late.run.trace.some((entry) => entry.port === 'timeout'));
  assert.ok(!late.run.trace.some((entry) => entry.port === 'failed'));
});

test('a customer Contact Governance restricts leaves by failed before any session', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const restricted = step(
    compiled,
    first.run,
    { type: 'participant.error', token: token(first.run), error: 'RESTRICTED' },
    env(1),
  );
  assert.ok(restricted.run.trace.some((entry) => entry.note === 'participant-error:RESTRICTED'));
  assert.ok(restricted.run.trace.some((entry) => entry.port === 'failed'));
  assert.ok(!restricted.run.trace.some((entry) => entry.port === 'timeout'));
});

test('a customer who leaves ends the session with the participant', () => {
  const compiled = compile(botFlow());
  const first = begin(compiled);
  const left = step(compiled, first.run, { type: 'abandon' }, env(1));
  const [end] = send(left.effects);
  assert.equal(end?.reason, 'CUSTOMER_LEFT');
  assert.equal(left.run.outcome?.kind, 'ABANDONED');
});

/** start → api → success: END / failed: queue */
function apiFlow(): FlowDocumentV1 {
  const doc = mutable(botFlow());
  doc.nodes[0] = {
    nodeId: 'bot',
    type: 'API',
    config: {
      connectionId: CONNECTION,
      method: 'POST',
      path: '/orders/{{vars.intent}}/status',
      body: [
        { name: 'name', var: 'intent' },
        { name: 'id', var: 'idCard', allowSensitive: true },
      ],
      timeoutMs: 2000,
      retries: 1,
      results: [
        { path: 'data.status', var: 'orderStatus' },
        { path: 'data.items.0.score', var: 'score' },
        { path: 'data.secret', var: 'idCard' },
      ],
    },
  } as never;
  doc.edges = [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'bot' } },
    { edgeId: 'e2', source: { nodeId: 'bot', portId: 'success' }, target: { nodeId: 'done' } },
    { edgeId: 'e3', source: { nodeId: 'bot', portId: 'failed' }, target: { nodeId: 'q' } },
    { edgeId: 'e6', source: { nodeId: 'q', portId: 'failed' }, target: { nodeId: 'closed' } },
  ];
  doc.variables[0] = { key: 'intent', type: 'string', defaultValue: 'a/b?c' };
  return doc as unknown as FlowDocumentV1;
}

test('API refuses a sensitive variable in the path and a body on GET', () => {
  const doc = mutable(apiFlow());
  Object.assign(doc.nodes[0]!.config, { path: '/x/{{vars.idCard}}' });
  assert.ok(codes(doc).includes('SENSITIVE_NOT_ALLOWED'));
  const get = mutable(apiFlow());
  Object.assign(get.nodes[0]!.config, { method: 'GET' });
  assert.ok(codes(get).includes('CONFIG_INVALID'));
  const escape = mutable(apiFlow());
  Object.assign(escape.nodes[0]!.config, { path: '/a/../admin' });
  assert.ok(codes(escape).includes('CONFIG_INVALID'));
});

test('API sends the call with URL-encoded values and maps the answer on success', () => {
  const compiled = compile(apiFlow());
  assert.deepEqual(compiled.references.connectionIds, [CONNECTION]);
  const first = begin(compiled);
  const call = first.effects.find((e) => e.type === 'http.call') as Extract<
    FlowEffect,
    { type: 'http.call' }
  >;
  assert.equal(call.path, '/orders/a%2Fb%3Fc/status');
  assert.deepEqual(call.body, { name: 'a/b?c', id: null });
  assert.deepEqual(nextWakeAt(first.run), new Date(NOW.getTime() + 19_000));
  const done = step(
    compiled,
    first.run,
    {
      type: 'http.result',
      token: token(first.run),
      ok: true,
      status: 200,
      body: { data: { status: 'shipped', items: [{ score: 7 }], secret: '1234' } },
    },
    env(1),
  );
  assert.equal(done.run.vars.orderStatus, 'shipped');
  assert.equal(done.run.vars.score, 7);
  assert.equal(maskSensitive(compiled, done.run).idCard, MASKED);
  assert.ok(!JSON.stringify(done.run.trace).includes('1234'), 'a sensitive result is not traced');
  assert.equal(done.run.outcome?.kind, 'ENDED');
});

test('API leaves by failed on an error status, and when the result is lost', () => {
  const compiled = compile(apiFlow());
  const first = begin(compiled);
  const failed = step(
    compiled,
    first.run,
    { type: 'http.result', token: token(first.run), ok: true, status: 500 },
    env(1),
  );
  assert.equal(
    failed.effects.some((e) => e.type === 'enqueue'),
    true,
  );
  const lost = step(compiled, first.run, { type: 'timer', token: token(first.run) }, env(19));
  assert.ok(lost.run.trace.some((entry) => entry.note === 'call-lost'));
});

test('API restricted by Contact Governance leaves by failed and says why', () => {
  const compiled = compile(apiFlow());
  const first = begin(compiled);
  const restricted = step(
    compiled,
    first.run,
    { type: 'http.result', token: token(first.run), ok: false, error: 'RESTRICTED' },
    env(1),
  );
  assert.ok(restricted.run.trace.some((entry) => entry.note === 'restricted'));
  assert.ok(restricted.run.trace.some((entry) => entry.port === 'failed'));
  // even an answer that looks fine is not taken when it says it was restricted
  const odd = step(
    compiled,
    first.run,
    { type: 'http.result', token: token(first.run), ok: true, status: 200, error: 'RESTRICTED' },
    env(1),
  );
  assert.ok(odd.run.trace.some((entry) => entry.port === 'failed'));
});

test('a missing or mistyped result becomes null', () => {
  const compiled = compile(apiFlow());
  const first = begin(compiled);
  const done = step(
    compiled,
    first.run,
    { type: 'http.result', token: token(first.run), ok: true, status: 204, body: { data: [] } },
    env(1),
  );
  assert.equal(done.run.vars.orderStatus, null);
  assert.equal(done.run.vars.score, null);
});

test('API refuses encoded dots or slashes and the customer name in the path', () => {
  for (const path of ['/a/%2e%2e/admin', '/a/%2F/b', '/x/{{system.customerName}}']) {
    const doc = mutable(apiFlow());
    Object.assign(doc.nodes[0]!.config, { path });
    assert.equal(compileFlow(doc).ok, false, path);
  }
});

test('a path value that would leave the endpoint path is not sent', () => {
  const cases: [string, FlowDocumentV1['variables'][number]['defaultValue']][] = [
    ['..', '..'],
    ['.', '.'],
    ['empty', null],
  ];
  for (const [label, value] of cases) {
    const doc = mutable(apiFlow());
    doc.variables[0] = { key: 'intent', type: 'string', defaultValue: value };
    const compiled = compile(doc);
    const first = begin(compiled);
    assert.equal(
      first.effects.some((e) => e.type === 'http.call'),
      false,
      label,
    );
    assert.ok(
      first.run.trace.some((entry) => entry.note === 'path-invalid'),
      label,
    );
  }
  const twoValues = mutable(apiFlow());
  Object.assign(twoValues.nodes[0]!.config, { path: '/{{vars.score}}/{{vars.intent}}' });
  twoValues.variables[0] = { key: 'intent', type: 'string', defaultValue: 'evil.example' };
  const first = begin(compile(twoValues));
  assert.equal(
    first.effects.some((e) => e.type === 'http.call'),
    false,
  );
});

test('a result string with a control character is not taken', () => {
  const compiled = compile(apiFlow());
  const first = begin(compiled);
  const done = step(
    compiled,
    first.run,
    {
      type: 'http.result',
      token: token(first.run),
      ok: true,
      status: 200,
      body: { data: { status: 'a\u0000b' } },
    },
    env(1),
  );
  assert.equal(done.run.vars.orderStatus, null);
});

test('only a handoff keeps a summary, and a new session clears the last one', () => {
  const doc = mutable(botFlow());
  doc.edges = doc.edges.map((edge) =>
    edge.edgeId === 'e3' ? { ...edge, target: { nodeId: 'bot' } } : edge,
  );
  const compiled = compile(doc);
  const first = begin(compiled);
  const handed = step(
    compiled,
    first.run,
    {
      type: 'participant.reply',
      token: token(first.run),
      reply: reply(first.run, { status: 'handoff', handoff: { summary: 'first bot' } }),
    },
    env(1),
  );
  assert.equal(handed.run.wait?.kind, 'PARTICIPANT', 'the handoff port loops to the bot again');
  assert.equal(handed.run.handoff, null);
  const failed = step(
    compiled,
    handed.run,
    {
      type: 'participant.reply',
      token: token(handed.run),
      reply: reply(handed.run, { status: 'failed', handoff: { summary: 'not a handoff' } }),
    },
    env(2),
  );
  assert.equal(failed.run.handoff, null);
});

test('messages beyond the pending limit are dropped and noted', () => {
  const compiled = compile(botFlow());
  let run = begin(compiled).run;
  for (let i = 0; i < 7; i += 1)
    run = step(compiled, run, { type: 'input', inputId: `m${i}`, text: `t${i}` }, env(1)).run;
  assert.equal((run.wait as { pending?: readonly string[] }).pending?.length, 5);
  assert.equal(run.trace.filter((entry) => entry.note === 'input-dropped').length, 2);
});

test('a customer message while an API call is in flight is ignored', () => {
  const compiled = compile(apiFlow());
  const first = begin(compiled);
  const said = step(compiled, first.run, { type: 'input', inputId: 'm1', text: 'hi' }, env(1));
  assert.equal(said.ignored, true);
});

test('copying a sensitive variable into a plain one is warned about', () => {
  const doc = mutable(botFlow());
  doc.nodes.push({
    nodeId: 'copy',
    type: 'SETVAR',
    config: { assignments: [{ var: 'intent', value: { var: 'idCard' } }] },
  } as never);
  assert.ok(compileFlow(doc).diagnostics.some((d) => d.code === 'SENSITIVE_COPIED'));
});
