import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import { startRun, type FlowCustomer } from './engine.js';
import { BILLING_QUEUE, SUPPORT_QUEUE, mutable } from './fixtures.js';

const NOW = new Date('2026-12-24T03:00:00.000Z');

/** identify → found: VIP? billing : support / notFound: support */
function identifyFlow(family: 'CHAT' | 'VOICE' = 'CHAT'): FlowDocumentV1 {
  const waiting = family === 'VOICE' ? { waiting: { maxWaitSec: 60 } } : {};
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family,
    variables: [
      { key: 'customer', type: 'string', showToAgent: true },
      { key: 'isVip', type: 'boolean', defaultValue: false },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'who',
        type: 'IDENTIFY',
        config: {
          assign: [
            { field: 'name', var: 'customer' },
            { field: 'vip', var: 'isVip' },
          ],
        },
      },
      {
        nodeId: 'vip',
        type: 'CONDITION',
        config: {
          kind: 'EXPRESSION',
          branches: [
            {
              portId: 'gold',
              expression: {
                language: 'DC_EXPR',
                version: 1,
                expression: {
                  type: 'comparison',
                  operator: 'eq',
                  left: { type: 'ref', path: ['vars', 'isVip'] },
                  right: { type: 'literal', value: true },
                },
              },
            },
          ],
        },
      },
      {
        nodeId: 'billing',
        type: 'QUEUE',
        config: { queue: { value: BILLING_QUEUE }, ...waiting },
      },
      {
        nodeId: 'support',
        type: 'QUEUE',
        config: { queue: { value: SUPPORT_QUEUE }, ...waiting },
      },
      { nodeId: 'closed', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'who' } },
      { edgeId: 'e2', source: { nodeId: 'who', portId: 'found' }, target: { nodeId: 'vip' } },
      {
        edgeId: 'e3',
        source: { nodeId: 'who', portId: 'notFound' },
        target: { nodeId: 'support' },
      },
      { edgeId: 'e4', source: { nodeId: 'vip', portId: 'gold' }, target: { nodeId: 'billing' } },
      { edgeId: 'e5', source: { nodeId: 'vip', portId: 'else' }, target: { nodeId: 'support' } },
      {
        edgeId: 'e6',
        source: { nodeId: 'billing', portId: 'failed' },
        target: { nodeId: 'closed' },
      },
      {
        edgeId: 'e7',
        source: { nodeId: 'support', portId: 'failed' },
        target: { nodeId: 'closed' },
      },
    ],
    settings: { fallbackNodeId: 'support' },
  } as unknown as FlowDocumentV1;
}

function compile(doc: unknown): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

function codes(doc: unknown): string[] {
  return compileFlow(doc).diagnostics.map((d) => d.code);
}

function run(customer: FlowCustomer | null | undefined, compiled = compile(identifyFlow())) {
  return startRun(
    compiled,
    { language: 'en', system: { channel: 'LINE', entryPointId: 'l1', customerName: 'Ann' } },
    { now: NOW, ...(customer !== undefined ? { customer } : {}) },
  ).run;
}

test('#1372 IDENTIFY compiles on both families and tells the host to load the customer', () => {
  assert.equal(compile(identifyFlow()).references.identifiesCustomer, true);
  assert.equal(compile(identifyFlow('VOICE')).references.identifiesCustomer, true);
});

test('#1372 a customer who is found fills the chosen variables and takes found', () => {
  const vip = run({ name: 'Somchai', company: null, vip: true });
  assert.equal(vip.vars.customer, 'Somchai');
  assert.equal(vip.vars.isVip, true);
  assert.equal(vip.wait?.kind, 'ENQUEUE');
  assert.equal((vip.wait as { nodeId: string }).nodeId, 'billing');
  // a field with no value leaves its variable as it was
  const plain = run({ name: null, company: 'ACME', vip: false });
  assert.equal(plain.vars.customer, null);
  assert.equal((plain.wait as { nodeId: string }).nodeId, 'support');
  assert.deepEqual(
    plain.trace.filter((entry) => entry.nodeId === 'who').map((entry) => entry.port),
    ['found'],
  );
  assert.ok(
    !JSON.stringify(vip.trace).includes('Somchai'),
    'the trace keeps the port, not what was found',
  );
});

test('#1372 no customer takes notFound; a host that loaded nothing fails the step to the fallback', () => {
  const unknown = run(null);
  assert.equal((unknown.wait as { nodeId: string }).nodeId, 'support');
  assert.equal(unknown.vars.customer, null);
  const unloaded = run(undefined);
  assert.ok(
    unloaded.trace.some((entry) => entry.note === 'failed:CUSTOMER_UNAVAILABLE'),
    JSON.stringify(unloaded.trace),
  );
  assert.equal(
    (unloaded.wait as { nodeId: string }).nodeId,
    'support',
    'the fallback takes the work',
  );
});

test('#1372 IDENTIFY refuses an unknown field, a wrong variable type, or a field set twice', () => {
  const doc = mutable(identifyFlow());
  const who = doc.nodes[0] as { config: { assign: { field: string; var: string }[] } };
  who.config.assign = [{ field: 'phone', var: 'customer' }];
  assert.ok(codes(doc).includes('CONFIG_INVALID'));
  who.config.assign = [{ field: 'vip', var: 'customer' }];
  assert.ok(codes(doc).includes('VARIABLE_TYPE_MISMATCH'));
  who.config.assign = [
    { field: 'name', var: 'customer' },
    { field: 'name', var: 'customer' },
  ];
  assert.ok(codes(doc).includes('CONFIG_INVALID'));
  who.config.assign = [];
  assert.deepEqual(codes(doc), []);
});

test('#1372 a customer name kept in a reported variable is warned about; a VIP flag is not', () => {
  const doc = mutable(identifyFlow());
  doc.variables = [
    { key: 'customer', type: 'string', reportable: true },
    { key: 'isVip', type: 'boolean', reportable: true },
  ] as typeof doc.variables;
  const result = compileFlow(doc);
  assert.equal(result.ok, true, 'a warning only');
  assert.deepEqual(
    result.diagnostics.filter((d) => d.code === 'CUSTOMER_DATA_REPORTED').map((d) => d.path),
    ['nodes[0].config.assign[0]'],
  );
});
