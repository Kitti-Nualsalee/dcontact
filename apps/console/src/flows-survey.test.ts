import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type FlowDocumentV1, type FlowNode } from '@d-contact/flow-engine';
import { simAnswer, simStart, type SimSettings } from './flows/simulator.js';
import { nodeSummary, portLabel } from './flows/labels.js';
import { defaultNode, paletteFor } from './flows/model.js';

/** survey → each exit ends with its own message */
function surveyFlow(survey: FlowNode = defaultNode('SURVEY', 'ask')): FlowDocumentV1 {
  const end = (nodeId: string, text: string) => ({
    nodeId,
    type: 'END' as const,
    config: { text: { th: text, en: text } },
  });
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [{ key: 'score', type: 'number' }],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [survey as never, end('thanks', 'Thanks'), end('none', 'None'), end('skip', 'Skip')],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'ask' } },
      { edgeId: 'e2', source: { nodeId: 'ask', portId: 'answered' }, target: { nodeId: 'thanks' } },
      { edgeId: 'e3', source: { nodeId: 'ask', portId: 'noAnswer' }, target: { nodeId: 'none' } },
      { edgeId: 'e4', source: { nodeId: 'ask', portId: 'skipped' }, target: { nodeId: 'skip' } },
    ],
    settings: { fallbackNodeId: 'none' },
  };
}

const asking = {
  ...defaultNode('SURVEY', 'ask'),
  config: {
    ...(defaultNode('SURVEY', 'ask').config as object),
    prompt: { th: 'พอใจไหม', en: 'Happy?' }, // allow-thai: a Thai prompt on purpose
    assign: 'score',
    // a trial asks whatever the sample: it draws none
    samplePercent: 10,
  },
} as FlowNode;

const settings: SimSettings = {
  language: 'en',
  channel: 'WEBCHAT',
  entryPointId: 'entry-1',
  customerName: 'Ann',
  at: new Date('2026-12-25T03:00:00Z'),
  queueStatus: {},
};

test('#1372 6g both families offer a survey; a new one needs its question first', () => {
  assert.ok(paletteFor('CHAT').advanced.includes('SURVEY'));
  assert.ok(paletteFor('VOICE').advanced.includes('SURVEY'));
  const fresh = defaultNode('SURVEY', 'ask');
  assert.equal(fresh.type, 'SURVEY');
  assert.equal((fresh.config as { suppressDays: number }).suppressDays, 30);
  assert.equal(compileFlow(surveyFlow()).ok, false);
  assert.ok(compileFlow(surveyFlow(asking)).ok);
});

test('#1372 6g the step says who is asked, and its exits are named', () => {
  const t = ((key: string, values?: object) =>
    values ? `${key} ${JSON.stringify(values)}` : key) as never;
  assert.equal(nodeSummary(t, asking, 'en'), 'nodeSummary.surveySample {"percent":10,"days":30}');
  assert.equal(nodeSummary(t, defaultNode('SURVEY', 'x'), 'en'), 'nodeSummary.survey {"days":30}');
  for (const port of ['answered', 'noAnswer', 'skipped'])
    assert.equal(portLabel(t, asking, port, 'en'), `port.survey.${port}`);
});

test('#1372 6g a trial always asks, shows the score it would keep, and keeps nothing', () => {
  const started = simStart(surveyFlow(asking), settings, []);
  assert.ok(started.ok);
  const asked = started.session.lines.at(-1) as unknown as {
    kind: string;
    quickReplies: { label: string }[];
  };
  assert.equal(asked.kind, 'bot');
  assert.deepEqual(
    asked.quickReplies.map((reply) => reply.label),
    ['1', '2', '3', '4', '5'],
  );
  const answered = simAnswer(started.session, '3', 'score3');
  assert.ok(answered.lines.some((line) => line.kind === 'survey' && line.score === 3));
  assert.equal(answered.run.vars.score, 3);
});
