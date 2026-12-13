import assert from 'node:assert/strict';
import test from 'node:test';
import type { BusinessHoursSchedule } from './business-hours.js';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import {
  MASKED,
  nextWakeAt,
  startRun,
  step,
  type FlowEnvironment,
  type FlowRunState,
} from './engine.js';
import { BILLING_QUEUE, SCHEDULE_ID, SUPPORT_QUEUE, mutable, supportFlow } from './fixtures.js';

const ALWAYS_OPEN: BusinessHoursSchedule = {
  timezone: 'Asia/Bangkok',
  weekly: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '24:00' })),
};
const ALWAYS_CLOSED: BusinessHoursSchedule = { timezone: 'Asia/Bangkok', weekly: [] };
const NOW = new Date('2026-12-14T03:00:00.000Z');

function compile(doc: FlowDocumentV1 = supportFlow()): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

function env(schedule: BusinessHoursSchedule | null = ALWAYS_OPEN, now = NOW): FlowEnvironment {
  return { now, businessHours: schedule ? { [SCHEDULE_ID]: schedule } : {} };
}

function start(compiled = compile(), environment = env(), language: 'th' | 'en' = 'en') {
  return startRun(
    compiled,
    { language, system: { channel: 'WEBCHAT', entryPointId: 'w1', customerName: 'Ann' } },
    environment,
  );
}

function later(seconds: number): Date {
  return new Date(NOW.getTime() + seconds * 1000);
}

test('greets, checks hours and waits at the menu with quick replies', () => {
  const { run, effects } = start();
  assert.equal(run.status, 'WAITING');
  assert.equal(run.wait?.kind, 'INPUT');
  assert.deepEqual(effects, [
    { type: 'message', text: 'Hello Ann' },
    {
      type: 'message',
      text: 'How can we help?',
      quickReplies: [
        { optionId: 'billing', label: 'Billing' },
        { optionId: 'support', label: 'Support' },
      ],
    },
  ]);
  assert.deepEqual(nextWakeAt(run), later(300));
});

test('uses the run language and falls back to the other language', () => {
  const { effects } = start(compile(), env(), 'th');
  assert.equal(effects[0]!.type === 'message' && effects[0]!.text, 'สวัสดีค่ะ Ann'); // allow-thai: Thai greeting fixture
  const closed = start(compile(), env(ALWAYS_CLOSED), 'th');
  assert.deepEqual(closed.effects.at(-2), { type: 'message', text: 'We are closed now' });
});

test('a tapped option queues the work with attached data, then hands off', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  const queued = step(
    compiled,
    waiting,
    { type: 'input', inputId: 'm1', text: 'Support', optionId: 'support' },
    env(),
  );
  assert.equal(queued.run.status, 'WAITING');
  assert.equal(queued.run.wait?.kind, 'ENQUEUE');
  const enqueue = queued.effects[0];
  assert.equal(enqueue?.type, 'enqueue');
  if (enqueue?.type !== 'enqueue') return;
  assert.equal(enqueue.queueId, SUPPORT_QUEUE);
  assert.equal(enqueue.priority, 5);
  assert.deepEqual(enqueue.attached, {
    variables: [{ key: 'topic', label: 'Topic', value: 'support' }],
    reportable: { topic: 'support' },
  });

  const done = step(
    compiled,
    queued.run,
    { type: 'enqueue.result', token: enqueue.token, ok: true },
    env(),
  );
  assert.equal(done.run.status, 'HANDED_OFF');
  assert.deepEqual(done.run.outcome, {
    kind: 'QUEUED',
    nodeId: 'q_support',
    queueId: SUPPORT_QUEUE,
  });
  // a terminal run ignores everything
  assert.equal(step(compiled, done.run, { type: 'abandon' }, env()).ignored, true);
});

test('typed answers match labels in any language, synonyms and option numbers', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  for (const [text, queue] of [
    ['  billing ', BILLING_QUEUE],
    ['BILL', BILLING_QUEUE],
    ['ค่าบริการ', BILLING_QUEUE], // allow-thai: Thai answer fixture
    ['2', SUPPORT_QUEUE],
  ] as const) {
    const result = step(compiled, waiting, { type: 'input', inputId: text, text }, env());
    const effect = result.effects[0];
    assert.equal(effect?.type === 'enqueue' && effect.queueId, queue, text);
  }
});

test('an unmatched answer re-prompts, then takes noMatch when attempts run out', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  const retry = step(
    compiled,
    waiting,
    { type: 'input', inputId: 'm1', text: 'hello?' },
    env(ALWAYS_OPEN, later(10)),
  );
  assert.equal(retry.run.wait?.kind === 'INPUT' && retry.run.wait.attempt, 2);
  assert.equal(
    retry.effects[0]?.type === 'message' && retry.effects[0].text,
    'Please pick one of the options',
  );
  assert.deepEqual(nextWakeAt(retry.run), later(310));
  assert.notEqual(retry.run.wait?.token, waiting.wait?.token);

  const exhausted = step(
    compiled,
    retry.run,
    { type: 'input', inputId: 'm2', text: 'what' },
    env(),
  );
  assert.equal(
    exhausted.effects[0]?.type === 'enqueue' && exhausted.effects[0].queueId,
    SUPPORT_QUEUE,
  );
  assert.ok(
    exhausted.run.trace.some((entry) => entry.nodeId === 'ask' && entry.port === 'noMatch'),
  );
});

test('replayed input and stale timers are ignored', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  const retry = step(compiled, waiting, { type: 'input', inputId: 'm1', text: 'x' }, env());
  assert.equal(
    step(compiled, retry.run, { type: 'input', inputId: 'm1', text: 'billing' }, env()).ignored,
    true,
  );

  const token = retry.run.wait!.token;
  const early = step(compiled, retry.run, { type: 'timer', token }, env(ALWAYS_OPEN, later(60)));
  assert.equal(early.ignored, true);
  const stale = step(
    compiled,
    retry.run,
    { type: 'timer', token: waiting.wait!.token },
    env(ALWAYS_OPEN, later(900)),
  );
  assert.equal(stale.ignored, true);
  const fired = step(compiled, retry.run, { type: 'timer', token }, env(ALWAYS_OPEN, later(900)));
  assert.equal(fired.run.status, 'ENDED');
  assert.deepEqual(fired.run.outcome, { kind: 'ENDED', nodeId: 'closed' });
  assert.deepEqual(fired.effects, [
    { type: 'message', text: 'We are closed now' },
    { type: 'close', reason: 'FLOW_ENDED' },
  ]);
});

test('a failed enqueue follows the failed exit', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  const queued = step(compiled, waiting, { type: 'input', inputId: 'm1', text: 'billing' }, env());
  const failed = step(
    compiled,
    queued.run,
    { type: 'enqueue.result', token: queued.run.wait!.token, ok: false },
    env(),
  );
  const effect = failed.effects[0];
  assert.equal(effect?.type === 'enqueue' && effect.queueId, SUPPORT_QUEUE);
  const stale = step(
    compiled,
    failed.run,
    { type: 'enqueue.result', token: queued.run.wait!.token, ok: true },
    env(),
  );
  assert.equal(stale.ignored, true);
});

test('a broken node goes to the fallback once, then the run fails for the host to queue', () => {
  const compiled = compile();
  // no schedule loaded: the condition fails and the fallback queue takes over
  const fallback = start(compiled, env(null));
  assert.equal(fallback.run.fallbackUsed, true);
  assert.equal(fallback.effects.at(-1)?.type, 'enqueue');

  // fallback itself broken: queue from a variable that is empty and no fallback queue
  const doc = mutable(supportFlow());
  doc.nodes.push({ nodeId: 'q_var', type: 'QUEUE', config: { queue: { var: 'topic' } } });
  doc.edges.push({
    edgeId: 'x',
    source: { nodeId: 'q_var', portId: 'failed' },
    target: { nodeId: 'closed' },
  });
  doc.nodes[1] = {
    nodeId: 'hours',
    type: 'CONDITION',
    config: { kind: 'BUSINESS_HOURS', scheduleId: SCHEDULE_ID },
  };
  doc.settings.fallbackNodeId = 'hours';
  const broken = start(compile(doc), env(null));
  assert.equal(broken.run.status, 'FAILED');
  assert.deepEqual(broken.run.outcome, {
    kind: 'FAILED',
    nodeId: 'hours',
    reason: 'BUSINESS_HOURS_UNAVAILABLE',
  });
});

test('a queue variable that is not a queue id takes the failed exit without enqueueing', () => {
  const doc = mutable(supportFlow());
  doc.nodes[3] = { nodeId: 'q_billing', type: 'QUEUE', config: { queue: { var: 'topic' } } };
  const compiled = compile(doc);
  const waiting = start(compiled).run;
  const result = step(compiled, waiting, { type: 'input', inputId: 'm1', text: 'billing' }, env());
  // topic = "billing" is not a uuid → failed → q_support
  assert.equal(result.effects[0]?.type === 'enqueue' && result.effects[0].queueId, SUPPORT_QUEUE);
});

test('the customer leaving ends the run as abandoned', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  const left = step(compiled, waiting, { type: 'abandon' }, env());
  assert.equal(left.run.status, 'ENDED');
  assert.deepEqual(left.run.outcome, { kind: 'ABANDONED', nodeId: 'ask' });
  assert.deepEqual(left.effects, []);
});

test('sensitive answers are masked in trace and never attached', () => {
  const doc = mutable(supportFlow());
  doc.nodes.push({
    nodeId: 'askId',
    type: 'COLLECT',
    config: {
      mode: 'TEXT',
      prompt: { en: 'Your ID card number?' },
      assign: 'idCard',
      minLength: 13,
      maxLength: 13,
      timeoutSec: 120,
      maxAttempts: 1,
    },
  });
  doc.edges[5]!.target.nodeId = 'askId'; // support → askId
  doc.edges.push(
    { edgeId: 'x1', source: { nodeId: 'askId', portId: 'done' }, target: { nodeId: 'q_support' } },
    {
      edgeId: 'x2',
      source: { nodeId: 'askId', portId: 'noMatch' },
      target: { nodeId: 'q_support' },
    },
    {
      edgeId: 'x3',
      source: { nodeId: 'askId', portId: 'timeout' },
      target: { nodeId: 'q_support' },
    },
  );
  const compiled = compile(doc);
  let run: FlowRunState = start(compiled).run;
  run = step(compiled, run, { type: 'input', inputId: 'm1', text: 'support' }, env()).run;
  const answered = step(
    compiled,
    run,
    { type: 'input', inputId: 'm2', text: '1234567890123' },
    env(),
  );
  assert.equal(answered.run.vars.idCard, '1234567890123');
  const entry = answered.run.trace.find((e) => e.nodeId === 'askId' && e.port === 'done');
  assert.equal(entry?.value, MASKED);
  assert.ok(!JSON.stringify(answered.run.trace).includes('1234567890123'));
  const enqueue = answered.effects[0];
  assert.ok(
    enqueue?.type === 'enqueue' && !JSON.stringify(enqueue.attached).includes('1234567890123'),
  );

  const short = step(compiled, run, { type: 'input', inputId: 'm3', text: '123' }, env());
  assert.ok(short.run.trace.some((e) => e.nodeId === 'askId' && e.port === 'noMatch'));
});

test('expressions branch on variables and system values', () => {
  const doc = mutable(supportFlow());
  doc.nodes.push({
    nodeId: 'route',
    type: 'CONDITION',
    config: {
      kind: 'EXPRESSION',
      branches: [
        {
          portId: 'line',
          expression: {
            language: 'DC_EXPR',
            version: 1,
            expression: {
              type: 'comparison',
              operator: 'eq',
              left: { type: 'ref', path: ['interaction', 'channel'] },
              right: { type: 'literal', value: 'LINE' },
            },
          },
        },
      ],
    },
  });
  doc.edges[1]!.target.nodeId = 'route'; // greet → route
  doc.edges.push(
    { edgeId: 'x1', source: { nodeId: 'route', portId: 'line' }, target: { nodeId: 'closed' } },
    { edgeId: 'x2', source: { nodeId: 'route', portId: 'else' }, target: { nodeId: 'hours' } },
  );
  const compiled = compile(doc);
  const web = start(compiled);
  assert.equal(web.run.status, 'WAITING');
  const line = startRun(compiled, { language: 'en', system: { channel: 'LINE' } }, env());
  assert.equal(line.run.status, 'ENDED');
});

test('setvar and queue status conditions', () => {
  const doc = mutable(supportFlow());
  doc.variables.push({ key: 'vip', type: 'boolean', defaultValue: false });
  doc.nodes.push(
    {
      nodeId: 'mark',
      type: 'SETVAR',
      config: { assignments: [{ var: 'vip', value: { value: true } }] },
    },
    {
      nodeId: 'busy',
      type: 'CONDITION',
      config: {
        kind: 'QUEUE_STATUS',
        queueId: SUPPORT_QUEUE,
        metric: 'AVAILABLE_AGENTS',
        operator: 'gt',
        value: 0,
      },
    },
  );
  doc.edges[1]!.target.nodeId = 'mark';
  doc.edges.push(
    { edgeId: 'x1', source: { nodeId: 'mark', portId: 'next' }, target: { nodeId: 'busy' } },
    { edgeId: 'x2', source: { nodeId: 'busy', portId: 'yes' }, target: { nodeId: 'hours' } },
    { edgeId: 'x3', source: { nodeId: 'busy', portId: 'no' }, target: { nodeId: 'closed' } },
  );
  const compiled = compile(doc);
  const status = (availableAgents: number): FlowEnvironment => ({
    ...env(),
    queueStatus: { [SUPPORT_QUEUE]: { availableAgents, waiting: 0, oldestWaitSec: 0 } },
  });
  const open = start(compiled, status(2));
  assert.equal(open.run.vars.vip, true);
  assert.equal(open.run.status, 'WAITING');
  assert.equal(start(compiled, status(0)).run.status, 'ENDED');
});

test('the run step limit stops a flow that keeps re-prompting forever', () => {
  const doc = mutable(supportFlow());
  doc.edges[6]!.target.nodeId = 'ask'; // noMatch → ask
  const ask = doc.nodes[2] as { config: { maxAttempts: number } };
  ask.config.maxAttempts = 1;
  const compiled = compile(doc);
  let run = start(compiled).run;
  for (let i = 0; i < 600 && run.status === 'WAITING'; i += 1)
    run = step(compiled, run, { type: 'input', inputId: `m${i}`, text: 'nope' }, env()).run;
  assert.equal(run.status, 'FAILED');
  assert.equal(run.outcome?.kind === 'FAILED' && run.outcome.reason, 'STEP_LIMIT');
  assert.ok(run.trace.length <= 200);
  assert.ok(run.traceDropped > 0);
});

test('input while waiting for the queue is ignored', () => {
  const compiled = compile();
  const waiting = start(compiled).run;
  const queued = step(compiled, waiting, { type: 'input', inputId: 'm1', text: 'billing' }, env());
  assert.equal(
    step(compiled, queued.run, { type: 'input', inputId: 'm2', text: 'hello' }, env()).ignored,
    true,
  );
});
