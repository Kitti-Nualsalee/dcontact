import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { DtmfKey, FlowDocumentV1 } from './document.js';
import {
  MASKED,
  nextWakeAt,
  startRun,
  step,
  type FlowEnvironment,
  type FlowEvent,
  type FlowRunState,
} from './engine.js';
import { BILLING_QUEUE, SCHEDULE_ID, SUPPORT_QUEUE, mutable } from './fixtures.js';

const clip = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GREETING = clip(1);
const MENU = clip(2);
const RETRY = clip(3);
const ASK_ID = clip(4);
const BYE = clip(5);
const HOLD = clip(6);
const NOBODY = clip(7);
const MENU_EN = clip(8);
const ASK_ID_EN = clip(9);
const NOW = new Date('2026-12-15T03:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const env = (seconds = 0, extra: Partial<FlowEnvironment> = {}): FlowEnvironment => ({
  now: later(seconds),
  ...extra,
});

/** Greeting → menu (1 billing, 2 support, 9 English) → account number → queue. */
function voiceFlow(): FlowDocumentV1 {
  const edge = (nodeId: string, portId: string, target: string) => ({
    edgeId: `${nodeId}_${portId}`,
    source: { nodeId, portId },
    target: { nodeId: target },
  });
  const waiting = {
    maxWaitSec: 180,
    audio: { th: [HOLD] },
    timeoutAudio: { th: [NOBODY] },
  };
  return {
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
        config: { audio: { th: [GREETING] }, interruptible: true },
      },
      {
        nodeId: 'menu',
        type: 'COLLECT',
        config: {
          mode: 'MENU',
          audio: { th: [MENU], en: [MENU_EN] },
          retryAudio: { th: [RETRY, MENU] },
          options: [
            { portId: 'billing', key: '1' },
            { portId: 'support', key: '2' },
            { portId: 'english', key: '9', language: 'en' },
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
          audio: { th: [ASK_ID], en: [ASK_ID_EN] },
          assign: 'account',
          minDigits: 3,
          maxDigits: 5,
          terminator: '#',
          interDigitSec: 3,
          timeoutSec: 8,
          maxAttempts: 2,
        },
      },
      {
        nodeId: 'q_billing',
        type: 'QUEUE',
        config: { queue: { value: BILLING_QUEUE }, waiting },
      },
      {
        nodeId: 'q_support',
        type: 'QUEUE',
        config: { queue: { value: SUPPORT_QUEUE }, waiting },
      },
      { nodeId: 'bye', type: 'END', config: { audio: { th: [BYE] } } },
    ],
    edges: [
      edge('start', 'next', 'greet'),
      edge('greet', 'next', 'menu'),
      edge('menu', 'billing', 'ask'),
      edge('menu', 'support', 'q_support'),
      edge('menu', 'english', 'ask'),
      edge('menu', 'noMatch', 'q_support'),
      edge('menu', 'timeout', 'bye'),
      edge('ask', 'done', 'q_billing'),
      edge('ask', 'noMatch', 'q_support'),
      edge('ask', 'timeout', 'bye'),
      edge('q_billing', 'failed', 'bye'),
      edge('q_support', 'failed', 'bye'),
    ],
    settings: { fallbackNodeId: 'q_support' },
  };
}

function compile(doc: unknown = voiceFlow()): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

/** Drives one call; every step continues from the state as stored in the database (JSON). */
class Call {
  run: FlowRunState;
  effects: ReturnType<typeof step>['effects'];
  ignored = false;
  private inputs = 0;

  constructor(
    readonly compiled = compile(),
    environment = env(),
  ) {
    const first = startRun(
      compiled,
      { language: 'th', system: { channel: 'VOICE', callerNumber: '0810000001' } },
      environment,
    );
    this.run = first.run;
    this.effects = first.effects;
  }

  send(event: FlowEvent, seconds = 0) {
    const stored = JSON.parse(JSON.stringify(this.run)) as FlowRunState;
    const result = step(this.compiled, stored, event, env(seconds));
    this.run = result.run;
    this.effects = result.effects;
    this.ignored = result.ignored;
    return this;
  }

  token() {
    return this.run.wait!.token;
  }

  played(seconds = 0, ok = true) {
    return this.send({ type: 'playback.result', token: this.token(), ok }, seconds);
  }

  press(keys: string, seconds = 0) {
    for (const digit of keys)
      this.send({ type: 'digit', inputId: `d${++this.inputs}`, digit: digit as DtmfKey }, seconds);
    return this;
  }

  timer(seconds: number) {
    return this.send({ type: 'timer', token: this.token() }, seconds);
  }

  clips() {
    return this.effects.flatMap((effect) => (effect.type === 'play' ? effect.clips : []));
  }
}

const atMenu = () => new Call().played(4);
const atAccount = () => atMenu().played(10).press('1', 11);

test('plays the greeting, then the menu, and only then counts the time to answer', () => {
  const call = new Call();
  assert.deepEqual(call.clips(), [GREETING]);
  assert.equal(call.run.wait?.kind, 'PLAYBACK');
  call.played(4);
  assert.deepEqual(call.clips(), [MENU]);
  assert.equal(call.run.nodeId, 'menu');
  call.played(10);
  assert.deepEqual(call.effects, []);
  assert.deepEqual(nextWakeAt(call.run), later(15));
});

test('the wait for a playback result is bounded by the length of the files', () => {
  const known = new Call(compile(), env(0, { promptDurationSec: { [GREETING]: 4.5 } }));
  assert.deepEqual(nextWakeAt(known.run), later(14.5));
  assert.deepEqual(nextWakeAt(new Call().run), later(600));
  // a lost result does not hold the caller: the flow goes on as if the prompt had ended
  known.timer(15);
  assert.deepEqual(known.clips(), [MENU]);
});

test('a key during the menu stops it and takes the option', () => {
  const call = atMenu();
  const token = call.token();
  call.press('2', 5);
  assert.deepEqual(call.effects[0], { type: 'playback.stop', token });
  const enqueue = call.effects[1]!;
  assert.equal(enqueue.type, 'enqueue');
  if (enqueue.type !== 'enqueue') return;
  assert.equal(enqueue.queueId, SUPPORT_QUEUE);
  assert.deepEqual(enqueue.waiting, {
    maxWaitSec: 180,
    clips: [HOLD],
    timeoutClips: [NOBODY],
  });
  assert.deepEqual(enqueue.attached.variables, [
    { key: 'topic', label: 'topic', value: 'support' },
  ]);
  call.send({ type: 'enqueue.result', token: enqueue.token, ok: true });
  assert.deepEqual(call.run.outcome, {
    kind: 'QUEUED',
    nodeId: 'q_support',
    queueId: SUPPORT_QUEUE,
  });
});

test('a key during an interruptible greeting answers the menu without playing it', () => {
  const call = new Call();
  const greeting = call.token();
  call.press('1', 1);
  assert.deepEqual(call.effects[0], { type: 'playback.stop', token: greeting });
  assert.deepEqual(call.clips(), [ASK_ID]);
  assert.equal(call.run.nodeId, 'ask');
  assert.equal(call.run.vars.topic, 'billing');
});

test('a wrong key during the greeting plays the retry prompt, and that prompt is the one waited for', () => {
  const call = new Call().press('7', 1);
  assert.deepEqual(call.clips(), [RETRY, MENU]);
  const play = call.effects.find((effect) => effect.type === 'play')!;
  assert.equal(play.type === 'play' && play.token, call.token());
  assert.ok(
    !call.effects.some(
      (effect) => effect.type === 'playback.stop' && effect.token === call.token(),
    ),
  );
});

test('keys are not taken while a prompt that cannot be interrupted plays', () => {
  const doc = mutable(voiceFlow());
  (doc.nodes[0] as { config: { interruptible: boolean } }).config.interruptible = false;
  (doc.nodes[1] as { config: { interruptible?: boolean } }).config.interruptible = false;
  const call = new Call(compile(doc)).press('1', 1);
  assert.equal(call.ignored, true);
  assert.equal(call.run.nodeId, 'greet');
  call.played(4).press('1', 5);
  assert.equal(call.ignored, true);
  call.played(10).press('1', 11);
  assert.equal(call.run.nodeId, 'ask');
});

test('silence asks again, then leaves through timeout', () => {
  const call = atMenu().played(10);
  call.timer(14);
  assert.equal(call.ignored, true, 'a timer that comes early is dropped');
  call.timer(15);
  assert.deepEqual(call.clips(), [RETRY, MENU]);
  call.played(20).timer(25);
  assert.deepEqual(call.clips(), [BYE]);
  assert.equal(call.run.nodeId, 'bye');
});

test('a wrong key twice leaves through noMatch', () => {
  const call = atMenu().press('5', 5);
  assert.deepEqual(call.clips(), [RETRY, MENU]);
  call.press('6', 6);
  assert.equal(call.run.nodeId, 'q_support');
});

test('the language option switches the prompts that follow', () => {
  const call = atMenu().press('9', 5);
  assert.deepEqual(call.clips(), [ASK_ID_EN]);
  assert.equal(call.run.language, 'en');
  assert.equal(call.run.system.language, 'en');
});

test('a number ends at its end key, at its full length, or after a pause', () => {
  for (const finish of [
    (call: Call) => call.press('123#', 12),
    (call: Call) => call.press('12345', 12),
    (call: Call) => call.press('1234', 12).timer(15),
  ]) {
    const call = finish(atAccount());
    assert.equal(call.run.nodeId, 'q_billing');
    assert.match(String(call.run.vars.account), /^123/);
  }
});

test('the pause between keys restarts with every key', () => {
  const call = atAccount().press('1', 12);
  assert.deepEqual(nextWakeAt(call.run), later(15));
  call.press('2', 14);
  assert.deepEqual(nextWakeAt(call.run), later(17));
  assert.deepEqual(call.effects, []);
});

test('a number that is too short is asked again, then leaves through noMatch', () => {
  const call = atAccount().press('12#', 12);
  assert.deepEqual(call.clips(), [ASK_ID]);
  assert.equal(call.run.wait?.kind === 'INPUT' && call.run.wait.digits, undefined);
  call.press('1*', 13);
  assert.equal(call.run.nodeId, 'q_support');
});

test('a sensitive number is masked in the path and never attached', () => {
  const call = atAccount().press('98765', 12);
  assert.ok(!JSON.stringify(call.run.trace).includes('98765'));
  assert.ok(call.run.trace.some((entry) => entry.value === MASKED));
  assert.ok(!JSON.stringify(call.effects).includes('98765'));
  assert.ok(!JSON.stringify(call.run.wait).includes('98765'));
});

test('a replayed key and a late playback result change nothing', () => {
  const call = atAccount();
  const old = call.token();
  call.press('1', 12);
  call.send({ type: 'digit', inputId: call.run.lastInputId!, digit: '1' }, 12);
  assert.equal(call.ignored, true);
  call.send({ type: 'playback.result', token: old, ok: true }, 13);
  assert.equal(call.ignored, true, 'the prompt was stopped by the first key');
  assert.deepEqual(nextWakeAt(call.run), later(15));
});

test('a prompt that cannot be played sends the caller to the fallback', () => {
  const greeting = new Call().played(1, false);
  assert.equal(greeting.run.nodeId, 'q_support');
  assert.equal(greeting.run.fallbackUsed, true);
  const menu = atMenu().played(5, false);
  assert.equal(menu.run.nodeId, 'q_support');
});

test('the call is closed after the goodbye, also when the goodbye fails', () => {
  for (const ok of [true, false]) {
    const call = atMenu().played(10).timer(15).played(20).timer(25);
    assert.ok(!call.effects.some((effect) => effect.type === 'close'));
    call.played(30, ok);
    assert.deepEqual(call.effects, [{ type: 'close', reason: 'FLOW_ENDED' }]);
    assert.deepEqual(call.run.outcome, { kind: 'ENDED', nodeId: 'bye' });
  }
});

test('an END without a file closes at once, and a hang-up ends the run', () => {
  const doc = mutable(voiceFlow());
  (doc.nodes[5] as { config: object }).config = {};
  const call = new Call(compile(doc)).played(4).played(10).timer(15).played(20).timer(25);
  assert.deepEqual(call.effects, [{ type: 'close', reason: 'FLOW_ENDED' }]);
  const gone = atMenu().send({ type: 'abandon' });
  assert.equal(gone.run.outcome?.kind, 'ABANDONED');
  assert.equal(gone.press('1').ignored, true);
});

test('lists every prompt file and queue the flow refers to', () => {
  const { references } = compile();
  assert.deepEqual(
    references.promptAssetIds,
    [GREETING, MENU, RETRY, ASK_ID, BYE, HOLD, NOBODY, MENU_EN, ASK_ID_EN].sort(),
  );
  assert.deepEqual(references.queueIds, [SUPPORT_QUEUE, BILLING_QUEUE].sort());
});

test('refuses voice settings that cannot run', () => {
  const broken = (change: (doc: ReturnType<typeof mutable<FlowDocumentV1>>) => void) => {
    const doc = mutable(voiceFlow());
    change(doc);
    const result = compileFlow(doc);
    assert.equal(result.ok, false);
    return result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
  };
  const config = (doc: any, index: number) => doc.nodes[index].config;
  assert.deepEqual(
    broken((doc) => (config(doc, 0).audio = { th: [] })),
    ['AUDIO_MISSING'],
  );
  assert.deepEqual(
    broken((doc) => (config(doc, 0).audio = { th: ['../../etc/passwd'] })),
    ['CONFIG_INVALID', 'AUDIO_MISSING'],
  );
  assert.deepEqual(
    broken((doc) => (config(doc, 1).options[1].key = '1')),
    ['KEY_DUPLICATE'],
  );
  assert.deepEqual(
    broken((doc) => (config(doc, 1).options[1].key = '12')),
    ['CONFIG_INVALID'],
  );
  assert.deepEqual(
    broken((doc) => (config(doc, 2).minDigits = 9)),
    ['CONFIG_INVALID'],
  );
  assert.deepEqual(
    broken((doc) => delete config(doc, 3).waiting),
    ['CONFIG_INVALID'],
  );
  assert.deepEqual(
    broken((doc) => (config(doc, 5).text = { th: 'bye' })),
    ['CONFIG_INVALID'],
  );
  assert.ok(
    broken((doc) => (config(doc, 1).mode = 'QUICK_REPLY')).includes('CONFIG_INVALID'),
    'a chat question is not available on a call',
  );
});

test('a chat flow cannot use voice settings', () => {
  const doc = mutable(voiceFlow()) as { family: string };
  doc.family = 'CHAT';
  const result = compileFlow(doc);
  assert.equal(result.ok, false);
  const paths = result.diagnostics.map((d) => d.path);
  assert.ok(paths.includes('nodes[0].config.audio'));
  assert.ok(paths.includes('nodes[3].config.waiting'));
});

test('a business-hours question works on a call', () => {
  const doc = mutable(voiceFlow());
  doc.nodes.push({
    nodeId: 'hours',
    type: 'CONDITION',
    config: { kind: 'BUSINESS_HOURS', scheduleId: SCHEDULE_ID },
  } as (typeof doc.nodes)[number]);
  doc.edges[0]!.target.nodeId = 'hours';
  for (const [portId, target] of [
    ['open', 'greet'],
    ['closed', 'bye'],
  ] as const)
    doc.edges.push({
      edgeId: portId,
      source: { nodeId: 'hours', portId },
      target: { nodeId: target },
    });
  const closed = new Call(
    compile(doc),
    env(0, { businessHours: { [SCHEDULE_ID]: { timezone: 'Asia/Bangkok', weekly: [] } } }),
  );
  assert.deepEqual(closed.clips(), [BYE]);
});
