import assert from 'node:assert/strict';
import test from 'node:test';
import { type FlowDocumentV1 } from '@d-contact/flow-engine';
import { openPorts, portLabel, unconnectedLabel } from './flows/labels.js';
import {
  simQueueAnswer,
  simQueueWait,
  simQueueWaitEnd,
  simStart,
  type SimSettings,
} from './flows/simulator.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';
const BACKUP = '22222222-2222-4222-8222-222222222222';
const t = ((key: string) => key) as never;

/** queue (60 s) → overflow: backup queue */
function overflowFlow(connected: boolean): FlowDocumentV1 {
  const waiting = { maxWaitSec: 60 };
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'first', type: 'QUEUE', config: { queue: { value: QUEUE }, waiting } },
      { nodeId: 'backup', type: 'QUEUE', config: { queue: { value: BACKUP }, waiting } },
      { nodeId: 'end', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'first' } },
      { edgeId: 'e2', source: { nodeId: 'first', portId: 'failed' }, target: { nodeId: 'end' } },
      { edgeId: 'e3', source: { nodeId: 'backup', portId: 'failed' }, target: { nodeId: 'end' } },
      ...(connected
        ? [
            {
              edgeId: 'e4',
              source: { nodeId: 'first', portId: 'overflow' },
              target: { nodeId: 'backup' },
            },
          ]
        : []),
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

test('#1372 6b a voice queue names its overflow exit, which is not missing when left open', () => {
  const doc = overflowFlow(false);
  const first = doc.nodes[0]!;
  assert.deepEqual(openPorts(doc, first), [], 'only failed must lead somewhere, and it does');
  assert.equal(portLabel(t, first, 'overflow', 'en'), 'port.overflow');
  assert.equal(unconnectedLabel(t, first, 'overflow'), 'exits.optionalOpen');
  assert.equal(unconnectedLabel(t, first, 'failed'), 'exits.notConnected');
});

test('#1372 6b the trial lets the tester end the wait: an Agent answers, or the flow goes on', () => {
  const started = simStart(overflowFlow(true), settings, []);
  assert.ok(started.ok);
  const waiting = simQueueAnswer(started.session, 'primary');
  assert.deepEqual(simQueueWait(waiting), { queueId: QUEUE });
  const taken = simQueueWaitEnd(waiting, 'taken');
  assert.equal(taken.run.status, 'HANDED_OFF');
  assert.equal(taken.lines.at(-1)?.kind, 'queued');
  const overflow = simQueueWaitEnd(waiting, 'overflow');
  assert.equal(simQueueWait(overflow), null);
  assert.ok(overflow.lines.some((line) => line.kind === 'queueOverflow'));
  assert.equal(overflow.enqueue?.queueId, BACKUP, 'the backup queue is asked next');
  // without the exit connected the queue hands the call over at once
  const plain = simStart(overflowFlow(false), settings, []);
  assert.ok(plain.ok);
  assert.equal(simQueueAnswer(plain.session, 'primary').run.status, 'HANDED_OFF');
});
