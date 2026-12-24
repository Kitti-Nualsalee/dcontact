import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type FlowDocumentV1, type FlowNode } from '@d-contact/flow-engine';
import { simStart, type SimSettings } from './flows/simulator.js';
import { nodeSummary, portLabel } from './flows/labels.js';
import { defaultNode, paletteFor } from './flows/model.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';
const VIP_QUEUE = '22222222-2222-4222-8222-222222222222';

/** identify → found: VIP queue / notFound: queue */
const identifyFlow: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [
    { key: 'customer', type: 'string' },
    { key: 'vip', type: 'boolean' },
  ],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [
    {
      nodeId: 'who',
      type: 'IDENTIFY',
      config: {
        assign: [
          { field: 'name', var: 'customer' },
          { field: 'vip', var: 'vip' },
        ],
      },
    },
    { nodeId: 'vipQueue', type: 'QUEUE', config: { queue: { value: VIP_QUEUE } } },
    { nodeId: 'queue', type: 'QUEUE', config: { queue: { value: QUEUE } } },
    { nodeId: 'closed', type: 'END', config: {} },
  ],
  edges: [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'who' } },
    { edgeId: 'e2', source: { nodeId: 'who', portId: 'found' }, target: { nodeId: 'vipQueue' } },
    { edgeId: 'e3', source: { nodeId: 'who', portId: 'notFound' }, target: { nodeId: 'queue' } },
    {
      edgeId: 'e4',
      source: { nodeId: 'vipQueue', portId: 'failed' },
      target: { nodeId: 'closed' },
    },
    { edgeId: 'e5', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'closed' } },
  ],
  settings: { fallbackNodeId: 'queue' },
};

const settings = (customer: SimSettings['customer']): SimSettings => ({
  language: 'en',
  channel: 'LINE',
  entryPointId: 'entry-1',
  customerName: 'Ann',
  at: new Date('2026-12-24T03:00:00Z'),
  queueStatus: {},
  customer,
});

test('#1372 6a: both families offer Identify customer; a new one keeps nothing yet', () => {
  assert.ok(paletteFor('CHAT').advanced.includes('IDENTIFY'));
  assert.ok(paletteFor('VOICE').advanced.includes('IDENTIFY'));
  const node = defaultNode('IDENTIFY', 'who');
  assert.deepEqual(node, { nodeId: 'who', type: 'IDENTIFY', config: { assign: [] } });
  assert.ok(compileFlow({ ...identifyFlow, nodes: [node, ...identifyFlow.nodes.slice(1)] }).ok);
});

test('#1372 6a: the step sums up what it keeps and names its exits', () => {
  const t = ((key: string, options?: { count?: number }) =>
    options?.count === undefined ? key : `${key}:${options.count}`) as never;
  const who = identifyFlow.nodes[0] as FlowNode;
  assert.equal(nodeSummary(t, who, 'en'), 'nodeSummary.identify:2');
  assert.equal(nodeSummary(t, defaultNode('IDENTIFY', 'x'), 'en'), 'nodeSummary.identifyOnly');
  assert.equal(portLabel(t, who, 'found', 'en'), 'port.found');
  assert.equal(portLabel(t, who, 'notFound', 'en'), 'port.notFound');
});

test('#1372 6a: the trial finds the customer the tester picked, or none', () => {
  const known = simStart(identifyFlow, settings({ name: 'Ann', company: null, vip: true }), []);
  assert.ok(known.ok);
  assert.equal(known.session.run.vars.customer, 'Ann');
  assert.equal(known.session.run.vars.vip, true);
  assert.equal((known.session.run.wait as { nodeId: string }).nodeId, 'vipQueue');
  const unknown = simStart(identifyFlow, settings(null), []);
  assert.ok(unknown.ok);
  assert.equal(unknown.session.run.vars.customer, null);
  assert.equal((unknown.session.run.wait as { nodeId: string }).nodeId, 'queue');
});
