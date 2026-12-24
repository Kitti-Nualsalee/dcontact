import assert from 'node:assert/strict';
import test from 'node:test';
import { type FlowDocumentV1 } from '@d-contact/flow-engine';
import { nodeSummary, portLabel } from './flows/labels.js';
import { defaultNode, paletteFor } from './flows/model.js';
import {
  simStart,
  simVoicemailEnd,
  simVoicemailWait,
  type SimSettings,
} from './flows/simulator.js';

const QUEUE = '11111111-1111-4111-8111-111111111111';
const PROMPT = '22222222-2222-4222-8222-222222222222';
const t = ((key: string, values?: Record<string, unknown>) =>
  values ? `${key}:${JSON.stringify(values)}` : key) as never;

/** voicemail → left: end / not left: queue */
function voicemailFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'vm',
        type: 'VOICEMAIL',
        config: { audio: { en: [PROMPT] }, maxSec: 45, queueId: QUEUE },
      },
      {
        nodeId: 'queue',
        type: 'QUEUE',
        config: { queue: { value: QUEUE }, waiting: { maxWaitSec: 60 } },
      },
      { nodeId: 'end', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'vm' } },
      { edgeId: 'e2', source: { nodeId: 'vm', portId: 'recorded' }, target: { nodeId: 'end' } },
      { edgeId: 'e3', source: { nodeId: 'vm', portId: 'failed' }, target: { nodeId: 'queue' } },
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

test('#1372 6c a voicemail step is offered for calls only, starts at a minute and without a queue', () => {
  assert.ok(paletteFor('VOICE').advanced.includes('VOICEMAIL'));
  assert.ok(!paletteFor('CHAT').advanced.includes('VOICEMAIL'));
  const fresh = defaultNode('VOICEMAIL', 'n1', undefined, 'VOICE');
  assert.deepEqual(fresh.config, { maxSec: 60, queueId: '' });
  assert.equal(
    nodeSummary(t, fresh, 'en', () => ''),
    'nodeSummary.noQueue',
  );
  const chosen = { ...fresh, config: { maxSec: 45, queueId: QUEUE } } as typeof fresh;
  assert.equal(
    nodeSummary(t, chosen, 'en', () => ''),
    'nodeSummary.voicemail:{"seconds":45}',
  );
  assert.equal(portLabel(t, fresh, 'recorded', 'en'), 'port.voicemail.recorded');
  assert.equal(portLabel(t, fresh, 'failed', 'en'), 'port.voicemail.failed');
});

test('#1372 6c the trial plays the prompt, asks whether the message was kept and goes on by that exit', () => {
  const started = simStart(voicemailFlow(), settings, []);
  assert.ok(started.ok);
  assert.ok(
    started.session.lines.some((line) => line.kind === 'play' && line.clips.includes(PROMPT)),
  );
  assert.deepEqual(simVoicemailWait(started.session), { queueId: QUEUE, maxSec: 45 });
  const kept = simVoicemailEnd(started.session, true);
  assert.equal(simVoicemailWait(kept), null);
  assert.equal(kept.run.status, 'ENDED');
  assert.ok(kept.lines.some((line) => line.kind === 'voicemail' && line.kept));
  const lost = simVoicemailEnd(started.session, false);
  assert.equal(lost.enqueue?.queueId, QUEUE, 'not kept: the caller is queued');
});
