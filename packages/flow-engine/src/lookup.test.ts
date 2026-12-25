import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import { FLOW_NODE_TYPES_BY_FAMILY, dataTableKey, type FlowDocumentV1 } from './document.js';
import { startRun, step, type FlowDataTable, type FlowEffect } from './engine.js';
import { SUPPORT_QUEUE } from './fixtures.js';

const NOW = new Date('2026-12-25T03:00:00.000Z');
const BRANCHES = 'bbbbbbbb-0000-4000-8000-000000000001';

const edge = (from: string, port: string, to: string) => ({
  edgeId: `${from}-${port}`,
  source: { nodeId: from, portId: port },
  target: { nodeId: to },
});

/** ask the branch code → lookup → found: "Open {{hours}}" → queue / notFound: "Unknown" → queue */
function lookupFlow(config: Record<string, unknown> = {}): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'branch', type: 'string' },
      { key: 'hours', type: 'string', showToAgent: true },
      { key: 'staffed', type: 'boolean' },
      { key: 'count', type: 'number' },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'TEXT',
          prompt: { en: 'Branch?' },
          assign: 'branch',
          timeoutSec: 60,
          maxAttempts: 1,
        },
      },
      {
        nodeId: 'find',
        type: 'LOOKUP',
        config: {
          tableId: BRANCHES,
          key: { var: 'branch' },
          assign: [
            { column: 'hours', var: 'hours' },
            { column: 'staffed', var: 'staffed' },
          ],
          ...config,
        },
      },
      { nodeId: 'open', type: 'PLAY', config: { text: { en: 'Open {{vars.hours}}' } } },
      { nodeId: 'unknown', type: 'PLAY', config: { text: { en: 'Unknown' } } },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: SUPPORT_QUEUE } } },
      { nodeId: 'bye', type: 'END', config: { text: { en: 'Bye' } } },
    ],
    edges: [
      edge('start', 'next', 'ask'),
      edge('ask', 'done', 'find'),
      edge('ask', 'noMatch', 'bye'),
      edge('ask', 'timeout', 'bye'),
      edge('find', 'found', 'open'),
      edge('find', 'notFound', 'unknown'),
      edge('open', 'next', 'q'),
      edge('unknown', 'next', 'q'),
      edge('q', 'failed', 'bye'),
    ],
    settings: { fallbackNodeId: 'bye' },
  } as unknown as FlowDocumentV1;
}

const table: FlowDataTable = {
  columns: [
    { key: 'hours', type: 'string' },
    { key: 'staffed', type: 'boolean' },
  ],
  rows: { bkk: ['08:00-20:00', true], cnx: [null, false] },
};

function compile(doc: FlowDocumentV1): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

const texts = (effects: readonly FlowEffect[]) =>
  effects.filter((e) => e.type === 'message').map((e) => (e as { text: string }).text);

function answer(
  compiled: CompiledFlowV1,
  text: string,
  dataTables: Record<string, FlowDataTable> | undefined = { [BRANCHES]: table },
) {
  const env = { now: NOW, ...(dataTables ? { dataTables } : {}) };
  const started = startRun(compiled, { language: 'en', system: {} }, env);
  return step(compiled, started.run, { type: 'input', inputId: 'm1', text }, env);
}

test('#1372 6f a LOOKUP step compiles on both channels and names its table; its mistakes do not', () => {
  assert.ok(FLOW_NODE_TYPES_BY_FAMILY.CHAT.includes('LOOKUP'));
  assert.ok(FLOW_NODE_TYPES_BY_FAMILY.VOICE.includes('LOOKUP'));
  assert.deepEqual(compile(lookupFlow()).references.dataTableIds, [BRANCHES]);
  const codes = (doc: unknown) => compileFlow(doc).diagnostics.map((d) => d.code);
  assert.ok(codes(lookupFlow({ tableId: 'nope' })).includes('CONFIG_INVALID'));
  assert.ok(codes(lookupFlow({ key: { var: 'missing' } })).includes('VARIABLE_UNDECLARED'));
  assert.ok(
    codes(lookupFlow({ assign: [{ column: 'hours', var: 'missing' }] })).includes(
      'VARIABLE_UNDECLARED',
    ),
  );
  assert.ok(
    codes(
      lookupFlow({
        assign: [
          { column: 'hours', var: 'hours' },
          { column: 'hours', var: 'branch' },
        ],
      }),
    ).includes('CONFIG_INVALID'),
  );
  assert.ok(
    codes(lookupFlow({ assign: [{ column: 'Bad key', var: 'hours' }] })).includes('CONFIG_INVALID'),
  );
});

test('#1372 6f a key found copies its columns; spaces and case do not count', () => {
  assert.equal(dataTableKey('  BKK '), 'bkk');
  const found = answer(compile(lookupFlow()), ' BKK ');
  assert.deepEqual(texts(found.effects), ['Open 08:00-20:00']);
  assert.equal(found.run.vars.hours, '08:00-20:00');
  assert.equal(found.run.vars.staffed, true);
  assert.ok(found.run.trace.some((entry) => entry.nodeId === 'find' && entry.port === 'found'));
});

test('#1372 6f a key not in the table, or a value the row lacks, leaves the variables as they were', () => {
  const missing = answer(compile(lookupFlow()), 'hkt');
  assert.deepEqual(texts(missing.effects), ['Unknown']);
  assert.equal(missing.run.vars.hours, null);
  const partial = answer(compile(lookupFlow()), 'cnx');
  assert.equal(partial.run.vars.hours, null);
  assert.equal(partial.run.vars.staffed, false);
  // a column now of another type than the variable is not copied
  const retyped = answer(
    compile(lookupFlow({ assign: [{ column: 'hours', var: 'count' }] })),
    'bkk',
  );
  assert.equal(retyped.run.vars.count, null);
  assert.ok(retyped.run.trace.some((entry) => entry.nodeId === 'find' && entry.port === 'found'));
});

test('#1372 6f a table the host did not load fails to the fallback', () => {
  const lost = answer(compile(lookupFlow()), 'bkk', {});
  assert.deepEqual(texts(lost.effects), ['Bye']);
  assert.ok(lost.run.trace.some((entry) => entry.note === 'failed:DATA_TABLE_UNAVAILABLE'));
});

test('#1372 6f a key that names an object property is not a row', () => {
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const result = answer(compile(lookupFlow()), key);
    assert.deepEqual(texts(result.effects), ['Unknown'], key);
  }
});
