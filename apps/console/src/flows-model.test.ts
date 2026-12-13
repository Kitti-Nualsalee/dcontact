import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { placeDiagnostics, type FlowT } from './flows/labels.js';
import {
  applyCommand,
  autoLayout,
  editorDocument,
  editorReducer,
  initialEditor,
  layoutOf,
  localDiagnostics,
  outlineOrder,
} from './flows/model.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';

const starter: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [{ nodeId: 'end', type: 'END', config: {} }],
  edges: [{ edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'end' } }],
  settings: { fallbackNodeId: 'end' },
};

test('#1201 adding a node after a port inserts it, connects it and selects it', () => {
  let state = initialEditor(starter);
  state = editorReducer(state, {
    type: 'command',
    command: { type: 'ADD_NODE', nodeType: 'QUEUE', after: { nodeId: 'start', portId: 'next' } },
  });
  const document = editorDocument(state);
  assert.equal(state.selectedNodeId, 'queue1');
  assert.deepEqual(outlineOrder(document), ['start', 'queue1', 'end']);
  // the queue is still empty and its failed exit open: the compiler says so before the server does
  const { byNode, errors } = localDiagnostics(document);
  assert.ok(errors > 0);
  assert.ok(byNode.get('queue1')?.some((d) => d.code === 'PORT_UNCONNECTED'));
});

test('#1201 removing a quick reply option drops the edge of its exit; undo brings it back', () => {
  let document = applyCommand(starter, { type: 'ADD_NODE', nodeType: 'COLLECT' });
  document = applyCommand(document, {
    type: 'CONNECT',
    nodeId: 'collect1',
    portId: 'option2',
    targetId: 'end',
  });
  const collect = document.nodes.find((node) => node.nodeId === 'collect1')!;
  if (collect.type !== 'COLLECT' || collect.config.mode !== 'QUICK_REPLY') throw new Error('shape');
  let state = initialEditor(document);
  state = editorReducer(state, {
    type: 'command',
    command: {
      type: 'UPDATE_NODE',
      nodeId: 'collect1',
      node: {
        ...collect,
        config: { ...collect.config, options: collect.config.options.slice(0, 1) },
      },
    },
  });
  assert.equal(
    editorDocument(state).edges.some((edge) => edge.source.portId === 'option2'),
    false,
  );
  state = editorReducer(state, { type: 'undo' });
  assert.equal(
    editorDocument(state).edges.some((edge) => edge.source.portId === 'option2'),
    true,
  );
});

test('#1201 the trigger cannot be removed or targeted, and a finished flow compiles clean', () => {
  assert.equal(applyCommand(starter, { type: 'REMOVE_NODE', nodeId: 'start' }), starter);
  assert.equal(
    applyCommand(starter, { type: 'CONNECT', nodeId: 'start', portId: 'next', targetId: 'start' }),
    starter,
  );
  let document = applyCommand(starter, {
    type: 'ADD_NODE',
    nodeType: 'QUEUE',
    after: { nodeId: 'start', portId: 'next' },
  });
  document = applyCommand(document, {
    type: 'UPDATE_NODE',
    nodeId: 'queue1',
    node: { nodeId: 'queue1', type: 'QUEUE', config: { queue: { value: QUEUE } } },
  });
  document = applyCommand(document, {
    type: 'CONNECT',
    nodeId: 'queue1',
    portId: 'failed',
    targetId: 'end',
  });
  assert.equal(localDiagnostics(document).errors, 0);
});

test('#1201 the automatic layout puts each step under the step that first reaches it', () => {
  let document = applyCommand(starter, {
    type: 'ADD_NODE',
    nodeType: 'CONDITION',
    after: { nodeId: 'start', portId: 'next' },
  });
  document = applyCommand(document, {
    type: 'CONNECT',
    nodeId: 'condition1',
    portId: 'open',
    targetId: 'end',
  });
  document = applyCommand(document, {
    type: 'ADD_NODE',
    nodeType: 'PLAY',
    after: { nodeId: 'condition1', portId: 'closed' },
  });
  const layout = autoLayout(document);
  const start = layout.get('start')!;
  const condition = layout.get('condition1')!;
  const end = layout.get('end')!;
  const play = layout.get('play1')!;
  assert.ok(condition.y > start.y);
  assert.equal(end.y, play.y);
  assert.ok(end.x < play.x, 'exits are laid out in port order');
  // a step moved by hand keeps its place; the rest stay automatic
  const moved = applyCommand(document, { type: 'MOVE', nodeId: 'play1', x: 900, y: 40 });
  assert.deepEqual(layoutOf(moved).get('play1'), { x: 900, y: 40 });
  assert.deepEqual(layoutOf(moved).get('end'), layoutOf(document).get('end'));
});

test('#1201 server reference problems land on the steps that use the queue', () => {
  const t = ((key: string, options?: Record<string, unknown>) =>
    options ? `${key}:${JSON.stringify(options)}` : key) as unknown as FlowT;
  let document = applyCommand(starter, {
    type: 'ADD_NODE',
    nodeType: 'QUEUE',
    after: { nodeId: 'start', portId: 'next' },
  });
  document = applyCommand(document, {
    type: 'UPDATE_NODE',
    nodeId: 'queue1',
    node: { nodeId: 'queue1', type: 'QUEUE', config: { queue: { value: QUEUE } } },
  });
  const placed = placeDiagnostics(
    t,
    document,
    [
      {
        code: 'CONFIG_INVALID',
        severity: 'error',
        message: 'x',
        path: `references.queues.${QUEUE}`,
      },
      {
        code: 'PORT_UNCONNECTED',
        severity: 'error',
        message: 'x',
        nodeId: 'queue1',
        portId: 'failed',
      },
      { code: 'FALLBACK_MISSING', severity: 'warning', message: 'x' },
    ],
    'en',
  );
  assert.deepEqual(placed[0]!.nodeIds, ['queue1']);
  assert.equal(placed[0]!.text, 'diag.QUEUE_UNUSABLE');
  assert.match(placed[1]!.text, /diag.PORT_UNCONNECTED.*port.failed/);
  assert.deepEqual(placed.at(-1)!.nodeIds, []);
});
