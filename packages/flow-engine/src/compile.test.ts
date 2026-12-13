import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type FlowDiagnosticCode } from './compile.js';
import { BILLING_QUEUE, SCHEDULE_ID, SUPPORT_QUEUE, mutable, supportFlow } from './fixtures.js';

function codes(input: unknown): FlowDiagnosticCode[] {
  const result = compileFlow(input);
  return result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
}

test('compiles a valid chat flow and collects tenant references', () => {
  const result = compileFlow(supportFlow());
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  if (!result.ok) return;
  assert.equal(result.compiled.entryNodeId, 'greet');
  assert.equal(result.compiled.fallbackNodeId, 'q_support');
  assert.deepEqual(result.compiled.references.queueIds, [SUPPORT_QUEUE, BILLING_QUEUE].sort());
  assert.deepEqual(result.compiled.references.businessHoursIds, [SCHEDULE_ID]);
  assert.deepEqual(result.compiled.nodes.ask!.next, {
    billing: 'q_billing',
    support: 'q_support',
    noMatch: 'q_support',
    timeout: 'closed',
  });
  assert.equal(result.compiled.nodes.start!.type, 'TRIGGER');
});

test('rejects an exit that leads nowhere instead of ending the work silently', () => {
  const doc = mutable(supportFlow());
  doc.edges = doc.edges.filter((edge) => edge.edgeId !== 'e8');
  const result = compileFlow(doc);
  assert.equal(result.ok, false);
  const missing = result.diagnostics.find((d) => d.code === 'PORT_UNCONNECTED');
  assert.equal(missing?.nodeId, 'ask');
  assert.equal(missing?.portId, 'timeout');
});

test('rejects broken edges', () => {
  const unknownPort = mutable(supportFlow());
  unknownPort.edges.push({
    edgeId: 'x',
    source: { nodeId: 'greet', portId: 'failed' },
    target: { nodeId: 'closed' },
  });
  assert.ok(codes(unknownPort).includes('PORT_UNKNOWN'));

  const twice = mutable(supportFlow());
  twice.edges.push({
    edgeId: 'x',
    source: { nodeId: 'greet', portId: 'next' },
    target: { nodeId: 'closed' },
  });
  assert.ok(codes(twice).includes('PORT_CONNECTED_TWICE'));

  const toTrigger = mutable(supportFlow());
  toTrigger.edges[9]!.target.nodeId = 'start';
  assert.ok(codes(toTrigger).includes('EDGE_TARGET_TRIGGER'));

  const unknownTarget = mutable(supportFlow());
  unknownTarget.edges[9]!.target.nodeId = 'ghost';
  assert.ok(codes(unknownTarget).includes('EDGE_TARGET_UNKNOWN'));
});

test('requires a fallback step node', () => {
  const missing = mutable(supportFlow()) as { settings: Record<string, unknown> };
  missing.settings = {};
  assert.ok(codes(missing).includes('FALLBACK_MISSING'));

  const trigger = mutable(supportFlow());
  trigger.settings.fallbackNodeId = 'start';
  assert.ok(codes(trigger).includes('FALLBACK_INVALID'));
});

test('rejects a loop that never waits for the customer but allows one through a prompt', () => {
  const loop = mutable(supportFlow());
  loop.nodes.push({
    nodeId: 'set',
    type: 'SETVAR',
    config: { assignments: [{ var: 'topic', value: { value: 'x' } }] },
  });
  // q_support failed → set → q_support
  loop.edges[9]!.target.nodeId = 'set';
  loop.edges.push({
    edgeId: 'x',
    source: { nodeId: 'set', portId: 'next' },
    target: { nodeId: 'q_support' },
  });
  assert.ok(codes(loop).includes('CYCLE_WITHOUT_WAIT'));

  const reprompt = mutable(supportFlow());
  reprompt.edges[6]!.target.nodeId = 'ask'; // noMatch → ask again
  assert.equal(compileFlow(reprompt).ok, true);
});

test('checks variables used by text, assignments and expressions', () => {
  const text = mutable(supportFlow());
  (text.nodes[0] as { config: { text: Record<string, string> } }).config.text = {
    en: 'Hi {{vars.ghost}}',
  };
  assert.ok(codes(text).includes('VARIABLE_UNDECLARED'));

  const system = mutable(supportFlow());
  (system.nodes[0] as { config: { text: Record<string, string> } }).config.text = {
    en: 'Hi {{system.password}}',
  };
  assert.ok(codes(system).includes('SYSTEM_KEY_UNKNOWN'));

  const mismatch = mutable(supportFlow());
  mismatch.variables.push({ key: 'count', type: 'number' });
  mismatch.nodes.push({
    nodeId: 'set',
    type: 'SETVAR',
    config: { assignments: [{ var: 'count', value: { value: 'three' } }] },
  });
  mismatch.edges.push({
    edgeId: 'x',
    source: { nodeId: 'set', portId: 'next' },
    target: { nodeId: 'closed' },
  });
  assert.ok(codes(mismatch).includes('CONFIG_INVALID'));

  const fromVar = mutable(mismatch);
  (fromVar.nodes.at(-1) as { config: { assignments: unknown[] } }).config.assignments = [
    { var: 'count', value: { var: 'topic' } },
  ];
  assert.ok(codes(fromVar).includes('VARIABLE_TYPE_MISMATCH'));

  const expression = mutable(supportFlow());
  expression.nodes.push({
    nodeId: 'route',
    type: 'CONDITION',
    config: {
      kind: 'EXPRESSION',
      branches: [
        {
          portId: 'vip',
          expression: {
            language: 'DC_EXPR',
            version: 1,
            expression: {
              type: 'comparison',
              operator: 'eq',
              left: { type: 'ref', path: ['vars', 'tier'] },
              right: { type: 'literal', value: 'vip' },
            },
          },
        },
      ],
    },
  });
  expression.edges.push(
    { edgeId: 'x1', source: { nodeId: 'route', portId: 'vip' }, target: { nodeId: 'closed' } },
    { edgeId: 'x2', source: { nodeId: 'route', portId: 'else' }, target: { nodeId: 'closed' } },
  );
  assert.ok(codes(expression).includes('VARIABLE_UNDECLARED'));
  expression.variables.push({ key: 'tier', type: 'string' });
  assert.deepEqual(codes(expression), []);
});

test('rejects an invalid expression document', () => {
  const doc = mutable(supportFlow());
  doc.nodes.push({
    nodeId: 'route',
    type: 'CONDITION',
    config: {
      kind: 'EXPRESSION',
      branches: [
        {
          portId: 'yes1',
          expression: {
            language: 'JS',
            version: 1,
            expression: { type: 'literal', value: true },
          } as never,
        },
      ],
    },
  });
  doc.edges.push(
    { edgeId: 'x1', source: { nodeId: 'route', portId: 'yes1' }, target: { nodeId: 'closed' } },
    { edgeId: 'x2', source: { nodeId: 'route', portId: 'else' }, target: { nodeId: 'closed' } },
  );
  assert.ok(codes(doc).includes('EXPRESSION_INVALID'));
});

test('a sensitive variable cannot be shown to the agent', () => {
  const doc = mutable(supportFlow());
  doc.variables[1] = { key: 'idCard', type: 'string', sensitive: true, showToAgent: true };
  assert.ok(codes(doc).includes('VARIABLE_INVALID'));
});

test('quick reply options cannot reuse reserved or duplicate ports', () => {
  const reserved = mutable(supportFlow());
  const ask = reserved.nodes[2] as { config: { options: { portId: string }[] } };
  ask.config.options[0]!.portId = 'timeout';
  assert.ok(codes(reserved).includes('PORT_ID_INVALID'));

  const duplicate = mutable(supportFlow());
  const ask2 = duplicate.nodes[2] as { config: { options: { portId: string }[] } };
  ask2.config.options[1]!.portId = 'billing';
  assert.ok(codes(duplicate).includes('PORT_ID_DUPLICATE'));
});

test('voice flows are refused until round 3', () => {
  const doc = mutable(supportFlow()) as { family: string };
  doc.family = 'VOICE';
  assert.deepEqual(codes(doc), ['FAMILY_UNSUPPORTED']);
});

test('rejects malformed documents without throwing', () => {
  for (const input of [
    null,
    'flow',
    [],
    {},
    { schemaVersion: 'FLOW_AUTHORING_V1', family: 'CHAT' },
  ]) {
    const result = compileFlow(input);
    assert.equal(result.ok, false);
  }
  const badNode = mutable(supportFlow()) as { nodes: unknown[] };
  badNode.nodes.push({ nodeId: 'x', type: 'SCRIPT', config: {} }, { nodeId: 'y', type: 'PLAY' }, 7);
  const found = codes(badNode);
  assert.ok(found.includes('NODE_TYPE_UNKNOWN'));
  assert.ok(found.includes('CONFIG_INVALID'));
  assert.ok(found.includes('NODE_ID_INVALID'));
});

test('unreachable nodes are a warning, not a blocker', () => {
  const doc = mutable(supportFlow());
  doc.nodes.push({ nodeId: 'orphan', type: 'END', config: {} });
  const result = compileFlow(doc);
  assert.equal(result.ok, true);
  assert.ok(result.diagnostics.some((d) => d.code === 'NODE_UNREACHABLE' && d.nodeId === 'orphan'));
});

test('enforces collect limits', () => {
  const doc = mutable(supportFlow());
  const ask = doc.nodes[2] as { config: { timeoutSec: number; maxAttempts: number } };
  ask.config.timeoutSec = 5;
  ask.config.maxAttempts = 9;
  const found = codes(doc);
  assert.equal(found.filter((code) => code === 'CONFIG_INVALID').length, 2);
});
