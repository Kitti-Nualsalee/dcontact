import assert from 'node:assert/strict';
import test from 'node:test';
import { type FlowDocumentV1 } from '@d-contact/flow-engine';
import { nodeSummary, portLabel } from './flows/labels.js';
import { defaultNode, paletteFor } from './flows/model.js';
import { simCallbackEnd, simCallbackWait, simStart, type SimSettings } from './flows/simulator.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';
const t = ((key: string) => key) as never;

/** callback → booked: end / not booked: queue */
function callbackFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'book', type: 'CALLBACK', config: { queueId: QUEUE } },
      {
        nodeId: 'queue',
        type: 'QUEUE',
        config: { queue: { value: QUEUE }, waiting: { maxWaitSec: 60 } },
      },
      { nodeId: 'end', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'book' } },
      {
        edgeId: 'e2',
        source: { nodeId: 'book', portId: 'scheduled' },
        target: { nodeId: 'end' },
      },
      { edgeId: 'e3', source: { nodeId: 'book', portId: 'failed' }, target: { nodeId: 'queue' } },
      { edgeId: 'e4', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'end' } },
    ],
    settings: { fallbackNodeId: 'end' },
  } as FlowDocumentV1;
}

const settings: SimSettings = {
  language: 'en',
  channel: 'VOICE',
  entryPointId: 'entry-1',
  customerName: '',
  callerNumber: '0812345678',
  dialedNumber: '2000',
  at: new Date('2026-12-24T03:00:00Z'),
  queueStatus: {},
};

test('#1372 6c a callback step is offered for calls only and starts without a queue', () => {
  assert.ok(paletteFor('VOICE').advanced.includes('CALLBACK'));
  assert.ok(!paletteFor('CHAT').advanced.includes('CALLBACK'));
  const fresh = defaultNode('CALLBACK', 'n1', undefined, 'VOICE');
  assert.equal(
    nodeSummary(t, fresh, 'en', () => ''),
    'nodeSummary.noQueue',
  );
  assert.equal(portLabel(t, fresh, 'failed', 'en'), 'port.callback.failed');
  assert.equal(portLabel(t, fresh, 'scheduled', 'en'), 'port.callback.scheduled');
});

test('#1372 6c the trial asks whether the callback was booked and goes on by that exit', () => {
  const started = simStart(callbackFlow(), settings, []);
  assert.ok(started.ok);
  assert.deepEqual(simCallbackWait(started.session), { queueId: QUEUE });
  const booked = simCallbackEnd(started.session, true);
  assert.equal(simCallbackWait(booked), null);
  assert.equal(booked.run.status, 'ENDED');
  assert.ok(booked.lines.some((line) => line.kind === 'callback' && line.booked));
  const refused = simCallbackEnd(started.session, false);
  assert.equal(refused.enqueue?.queueId, QUEUE, 'not booked: the caller is queued');
});
