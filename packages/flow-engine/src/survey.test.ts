import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import { FLOW_NODE_TYPES_BY_FAMILY, type FlowDocumentV1 } from './document.js';
import { startRun, step, type FlowEffect, type FlowEnvironment } from './engine.js';
import { linkSubflows } from './subflow.js';

const NOW = new Date('2026-12-25T03:00:00.000Z');
const ASK = 'bbbbbbbb-0000-4000-8000-000000000001';
const BYE = 'bbbbbbbb-0000-4000-8000-000000000002';

const edge = (from: string, port: string, to: string) => ({
  edgeId: `${from}-${port}`,
  source: { nodeId: from, portId: port },
  target: { nodeId: to },
});

/** survey → answered: "Thanks {{score}}" / noAnswer: "No answer" / skipped: "Skipped", each then ends */
function surveyFlow(
  family: 'CHAT' | 'VOICE' = 'CHAT',
  config: Record<string, unknown> = {},
): FlowDocumentV1 {
  const voice = family === 'VOICE';
  const say = (text: string) => (voice ? { audio: { th: [BYE] } } : { text: { en: text } });
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family,
    variables: [
      { key: 'score', type: 'number' },
      { key: 'name', type: 'string' },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'SURVEY',
        config: {
          kind: 'CSAT',
          ...(voice
            ? { audio: { th: [ASK] }, timeoutSec: 5 }
            : { prompt: { en: 'How did we do? 1-5' }, timeoutSec: 60 }),
          maxAttempts: 2,
          assign: 'score',
          samplePercent: 100,
          suppressDays: 30,
          ...config,
        },
      },
      { nodeId: 'thanks', type: 'END', config: say('Thanks {{vars.score}}') },
      { nodeId: 'none', type: 'END', config: say('No answer') },
      { nodeId: 'skip', type: 'END', config: say('Skipped') },
    ],
    edges: [
      edge('start', 'next', 'ask'),
      edge('ask', 'answered', 'thanks'),
      edge('ask', 'noAnswer', 'none'),
      edge('ask', 'skipped', 'skip'),
    ],
    settings: { fallbackNodeId: 'none' },
  } as unknown as FlowDocumentV1;
}

function compile(doc: FlowDocumentV1): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

const texts = (effects: readonly FlowEffect[]) =>
  effects.filter((e) => e.type === 'message').map((e) => (e as { text: string }).text);
const surveys = (effects: readonly FlowEffect[]) =>
  effects.filter((e) => e.type === 'survey') as Extract<FlowEffect, { type: 'survey' }>[];

function start(compiled: CompiledFlowV1, env: Partial<FlowEnvironment> = {}) {
  return startRun(compiled, { language: 'en', system: {} }, { now: NOW, ...env });
}

test('#1372 6g a SURVEY step compiles on both channels and tells the host to load past asks', () => {
  assert.ok(FLOW_NODE_TYPES_BY_FAMILY.CHAT.includes('SURVEY'));
  assert.ok(FLOW_NODE_TYPES_BY_FAMILY.VOICE.includes('SURVEY'));
  assert.equal(compile(surveyFlow()).references.asksSurvey, true);
  assert.equal(compile(surveyFlow('VOICE')).references.asksSurvey, true);
  const codes = (doc: unknown) =>
    compileFlow(doc).diagnostics.map((d) => `${d.code}:${d.path ?? ''}`);
  const has = (doc: unknown, code: string, path: string) =>
    codes(doc).some((entry) => entry === `${code}:nodes[0].config.${path}`);
  assert.ok(has(surveyFlow('CHAT', { samplePercent: 0 }), 'CONFIG_INVALID', 'samplePercent'));
  assert.ok(has(surveyFlow('CHAT', { samplePercent: 101 }), 'CONFIG_INVALID', 'samplePercent'));
  assert.ok(has(surveyFlow('CHAT', { suppressDays: 366 }), 'CONFIG_INVALID', 'suppressDays'));
  assert.ok(has(surveyFlow('CHAT', { kind: 'NPS' }), 'CONFIG_INVALID', 'kind'));
  assert.ok(has(surveyFlow('CHAT', { assign: 'name' }), 'VARIABLE_TYPE_MISMATCH', 'assign'));
  assert.ok(has(surveyFlow('VOICE', { timeoutSec: 61 }), 'CONFIG_INVALID', 'timeoutSec'));
  assert.ok(
    compileFlow(surveyFlow('CHAT', { prompt: undefined })).diagnostics.some((d) =>
      d.path?.endsWith('.prompt'),
    ),
  );
  // asked every time is allowed
  compile(surveyFlow('CHAT', { suppressDays: 0 }));
});

test('#1372 6g a chat asks with buttons 1-5; a tap or a typed number is the score', () => {
  const compiled = compile(surveyFlow());
  const started = start(compiled, { surveyAskedAt: null });
  const message = started.effects.find((e) => e.type === 'message') as Extract<
    FlowEffect,
    { type: 'message' }
  >;
  assert.equal(message.text, 'How did we do? 1-5');
  assert.deepEqual(
    message.quickReplies?.map((reply) => reply.label),
    ['1', '2', '3', '4', '5'],
  );
  const tapped = step(
    compiled,
    started.run,
    { type: 'input', inputId: 'm1', text: '4', optionId: 'score4' },
    { now: NOW },
  );
  assert.deepEqual(surveys(tapped.effects), [
    { type: 'survey', nodeId: 'ask', kind: 'CSAT', score: 4, scale: 5 },
  ]);
  assert.deepEqual(texts(tapped.effects), ['Thanks 4']);
  assert.equal(tapped.run.vars.score, 4);
  assert.ok(tapped.run.trace.some((entry) => entry.port === 'answered' && entry.value === 4));
  const typed = step(
    compiled,
    started.run,
    { type: 'input', inputId: 'm1', text: ' 2 ' },
    { now: NOW },
  );
  assert.equal(surveys(typed.effects)[0]?.score, 2);
});

test('#1372 6g no answer is kept too, after the attempts or the time run out', () => {
  const compiled = compile(surveyFlow());
  const started = start(compiled);
  const wrong = step(
    compiled,
    started.run,
    { type: 'input', inputId: 'm1', text: 'great' },
    { now: NOW },
  );
  assert.deepEqual(surveys(wrong.effects), []);
  assert.deepEqual(texts(wrong.effects), ['How did we do? 1-5']);
  const again = step(
    compiled,
    wrong.run,
    { type: 'input', inputId: 'm2', text: '9' },
    { now: NOW },
  );
  assert.deepEqual(surveys(again.effects), [
    { type: 'survey', nodeId: 'ask', kind: 'CSAT', score: null, scale: 5 },
  ]);
  assert.deepEqual(texts(again.effects), ['No answer']);
  assert.equal(again.run.vars.score, null);

  const wait = started.run.wait as { token: string; expiresAt: string };
  const late = step(
    compiled,
    started.run,
    { type: 'timer', token: wait.token },
    { now: new Date(wait.expiresAt) },
  );
  assert.equal(surveys(late.effects)[0]?.score, null);
  assert.deepEqual(texts(late.effects), ['No answer']);
});

test('#1372 6g a customer asked in the last days, or a run outside the sample, is not asked', () => {
  const compiled = compile(surveyFlow());
  const lately = start(compiled, { surveyAskedAt: '2026-12-01T03:00:00.000Z' });
  assert.deepEqual(texts(lately.effects), ['Skipped']);
  assert.deepEqual(surveys(lately.effects), []);
  assert.ok(lately.run.trace.some((entry) => entry.note === 'survey-suppressed'));
  // 30 days and more ago, asked again
  const before = start(compiled, { surveyAskedAt: '2026-11-25T03:00:00.000Z' });
  assert.deepEqual(texts(before.effects), ['How did we do? 1-5']);
  // asked every time
  const always = compile(surveyFlow('CHAT', { suppressDays: 0 }));
  assert.deepEqual(texts(start(always, { surveyAskedAt: NOW.toISOString() }).effects), [
    'How did we do? 1-5',
  ]);

  const half = compile(surveyFlow('CHAT', { samplePercent: 50 }));
  assert.deepEqual(texts(start(half, { surveyRoll: 49 }).effects), ['How did we do? 1-5']);
  const out = start(half, { surveyRoll: 50 });
  assert.deepEqual(texts(out.effects), ['Skipped']);
  assert.ok(out.run.trace.some((entry) => entry.note === 'survey-not-sampled'));
});

test('#1372 6g a call asks with keys 1-5 after the prompt; another key asks again', () => {
  const compiled = compile(surveyFlow('VOICE'));
  const env = { now: NOW, promptDurationSec: { [ASK]: 3, [BYE]: 2 } };
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const play = started.effects.find((e) => e.type === 'play') as Extract<
    FlowEffect,
    { type: 'play' }
  >;
  assert.deepEqual(play.clips, [ASK]);
  const ended = step(
    compiled,
    started.run,
    { type: 'playback.result', token: play.token, ok: true },
    env,
  );
  const wrong = step(compiled, ended.run, { type: 'digit', inputId: 'k1', digit: '9' }, env);
  assert.deepEqual(surveys(wrong.effects), []);
  assert.ok(wrong.effects.some((e) => e.type === 'play'));
  const wrongPlay = wrong.effects.find((e) => e.type === 'play') as { token: string };
  const replayed = step(
    compiled,
    wrong.run,
    { type: 'playback.result', token: wrongPlay.token, ok: true },
    env,
  );
  const five = step(compiled, replayed.run, { type: 'digit', inputId: 'k2', digit: '5' }, env);
  assert.deepEqual(surveys(five.effects), [
    { type: 'survey', nodeId: 'ask', kind: 'CSAT', score: 5, scale: 5 },
  ]);
  assert.equal(five.run.vars.score, 5);
});

test('#1372 6g a customer who leaves while asked is kept as not answered', () => {
  const compiled = compile(surveyFlow());
  const asked = start(compiled);
  const left = step(compiled, asked.run, { type: 'abandon' }, { now: NOW });
  assert.deepEqual(surveys(left.effects), [
    { type: 'survey', nodeId: 'ask', kind: 'CSAT', score: null, scale: 5 },
  ]);
  // one who leaves before the question is not asked
  const doc = surveyFlow();
  const hello = { nodeId: 'hello', type: 'COLLECT', config: textAsk };
  const before = compile({
    ...doc,
    nodes: [hello, ...doc.nodes],
    edges: [
      edge('start', 'next', 'hello'),
      edge('hello', 'done', 'ask'),
      edge('hello', 'noMatch', 'ask'),
      edge('hello', 'timeout', 'ask'),
      ...doc.edges.slice(1),
    ],
  } as unknown as FlowDocumentV1);
  const waiting = start(before);
  assert.deepEqual(
    surveys(step(before, waiting.run, { type: 'abandon' }, { now: NOW }).effects),
    [],
  );
});

const textAsk = {
  mode: 'TEXT',
  prompt: { en: 'Your name?' },
  assign: 'name',
  timeoutSec: 60,
  maxAttempts: 1,
};

test('#1372 6g a key that skips the message before a survey is not a score', () => {
  const doc = surveyFlow('VOICE');
  const GREETING = 'bbbbbbbb-0000-4000-8000-000000000003';
  const compiled = compile({
    ...doc,
    nodes: [
      { nodeId: 'hello', type: 'PLAY', config: { audio: { th: [GREETING] }, interruptible: true } },
      ...doc.nodes,
    ],
    edges: [edge('start', 'next', 'hello'), edge('hello', 'next', 'ask'), ...doc.edges.slice(1)],
  } as unknown as FlowDocumentV1);
  const env = { now: NOW, promptDurationSec: { [ASK]: 3, [BYE]: 2, [GREETING]: 4 } };
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const pressed = step(compiled, started.run, { type: 'digit', inputId: 'k1', digit: '1' }, env);
  assert.deepEqual(surveys(pressed.effects), []);
  const question = pressed.effects.find((e) => e.type === 'play') as { clips: readonly string[] };
  assert.deepEqual(question.clips, [ASK]);
  assert.equal(pressed.run.vars.score, null);
});

test('#1372 6g a second survey in the same run counts the first question', () => {
  const doc = surveyFlow('CHAT', { maxAttempts: 1 });
  const second = { ...doc.nodes[0], nodeId: 'again' };
  const compiled = compile({
    ...doc,
    nodes: [...doc.nodes, second],
    edges: [
      ...doc.edges.filter((e) => e.edgeId !== 'ask-noAnswer'),
      edge('ask', 'noAnswer', 'again'),
      edge('again', 'answered', 'thanks'),
      edge('again', 'noAnswer', 'none'),
      edge('again', 'skipped', 'skip'),
    ],
  } as unknown as FlowDocumentV1);
  const asked = start(compiled);
  const wait = asked.run.wait as { token: string; expiresAt: string };
  const late = step(
    compiled,
    asked.run,
    { type: 'timer', token: wait.token },
    { now: new Date(wait.expiresAt) },
  );
  assert.equal(surveys(late.effects).length, 1);
  assert.deepEqual(texts(late.effects), ['Skipped']);
});

test('#1372 6g a survey in a subflow names the subflow version it asked from', async () => {
  const SURVEY_FLOW = 'bbbbbbbb-0000-4000-8000-0000000000ff';
  const sub = {
    ...surveyFlow(),
    kind: 'SUBFLOW',
    contract: { inputs: [], outputs: [] },
  } as unknown as FlowDocumentV1;
  const main = compile({
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'csat', type: 'SUBFLOW', config: { flowId: SURVEY_FLOW } },
      { nodeId: 'end', type: 'END', config: { text: { en: 'Bye' } } },
    ],
    edges: [edge('start', 'next', 'csat'), edge('csat', 'done', 'end')],
    settings: { fallbackNodeId: 'end' },
  } as unknown as FlowDocumentV1);
  const linked = await linkSubflows('bbbbbbbb-0000-4000-8000-0000000000aa', main, async () => ({
    versionId: 'v-7',
    compiled: compile(sub),
  }));
  assert.equal(linked.ok, true, JSON.stringify(linked));
  const root = (linked as { compiled: CompiledFlowV1 }).compiled;
  const asked = start(root);
  const answered = step(
    root,
    asked.run,
    { type: 'input', inputId: 'i1', text: '2', optionId: 'score2' },
    { now: NOW },
  );
  assert.deepEqual(surveys(answered.effects), [
    {
      type: 'survey',
      nodeId: 'ask',
      kind: 'CSAT',
      score: 2,
      scale: 5,
      subflow: { flowId: SURVEY_FLOW, versionId: 'v-7' },
    },
  ]);
});

test('#1372 6g a host that cannot key customers asks no survey', () => {
  const compiled = compile(surveyFlow());
  const off = start(compiled, { surveyUnavailable: true });
  assert.deepEqual(texts(off.effects), ['Skipped']);
  assert.equal(off.run.trace.find((entry) => entry.nodeId === 'ask')?.note, 'survey-unavailable');
});
