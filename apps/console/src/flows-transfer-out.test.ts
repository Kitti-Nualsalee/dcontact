import assert from 'node:assert/strict';
import test from 'node:test';
import { type FlowDocumentV1 } from '@d-contact/flow-engine';
import { nodeSummary, portLabel } from './flows/labels.js';
import { defaultNode, paletteFor } from './flows/model.js';
import { simStart, simTransferEnd, simTransferWait, type SimSettings } from './flows/simulator.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';
const PROMPT = '22222222-2222-4222-8222-222222222222';
const t = ((key: string, values?: Record<string, unknown>) =>
  values ? `${key}:${JSON.stringify(values)}` : key) as never;

/** transfer → not connected: queue */
function transferFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'out',
        type: 'TRANSFER',
        config: { audio: { en: [PROMPT] }, number: '021000012', ringSec: 25 },
      },
      {
        nodeId: 'queue',
        type: 'QUEUE',
        config: { queue: { value: QUEUE }, waiting: { maxWaitSec: 60 } },
      },
      { nodeId: 'end', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'out' } },
      { edgeId: 'e2', source: { nodeId: 'out', portId: 'failed' }, target: { nodeId: 'queue' } },
      { edgeId: 'e3', source: { nodeId: 'queue', portId: 'failed' }, target: { nodeId: 'end' } },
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
  at: new Date('2026-12-25T03:00:00Z'),
  queueStatus: {},
};

test('#1372 6d a transfer step is offered for calls only and starts without a number', () => {
  assert.ok(paletteFor('VOICE').advanced.includes('TRANSFER'));
  assert.ok(!paletteFor('CHAT').advanced.includes('TRANSFER'));
  const fresh = defaultNode('TRANSFER', 'n1', undefined, 'VOICE');
  assert.deepEqual(fresh.config, { number: '', ringSec: 30 });
  assert.equal(nodeSummary(t, fresh, 'en'), 'nodeSummary.noNumber');
  const chosen = { ...fresh, config: { number: '021000012', ringSec: 30 } } as typeof fresh;
  assert.equal(nodeSummary(t, chosen, 'en'), 'nodeSummary.transfer:{"number":"021000012"}');
  assert.equal(portLabel(t, fresh, 'failed', 'en'), 'port.transfer.failed');
});

test('#1372 6d the trial plays the prompt, asks whether the number answers, and ends or goes on by failed', () => {
  const started = simStart(transferFlow(), settings, []);
  assert.ok(started.ok);
  assert.ok(
    started.session.lines.some((line) => line.kind === 'play' && line.clips.includes(PROMPT)),
  );
  assert.deepEqual(simTransferWait(started.session), { number: '021000012', ringSec: 25 });
  const answered = simTransferEnd(started.session, true);
  assert.equal(simTransferWait(answered), null);
  assert.deepEqual(answered.run.outcome, {
    kind: 'TRANSFERRED',
    nodeId: 'out',
    number: '021000012',
  });
  assert.ok(answered.lines.some((line) => line.kind === 'transfer' && line.connected));
  const missed = simTransferEnd(started.session, false);
  assert.equal(missed.enqueue?.queueId, QUEUE, 'not answered: the caller is queued');
});
