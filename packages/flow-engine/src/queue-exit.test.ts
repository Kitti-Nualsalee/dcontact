import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import { startRun, step, type FlowEffect, type FlowRunState } from './engine.js';
import { BILLING_QUEUE, SUPPORT_QUEUE, mutable } from './fixtures.js';

const clip = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HOLD = clip(1);
const NOBODY = clip(2);
const SORRY = clip(3);
const NOW = new Date('2026-12-24T03:00:00.000Z');
const env = { now: NOW, promptDurationSec: { [HOLD]: 5, [NOBODY]: 3, [SORRY]: 3 } };

/** queue (60 s) → overflow: second queue → overflow open / failed: sorry */
function overflowFlow(): FlowDocumentV1 {
  const waiting = { maxWaitSec: 60, audio: { th: [HOLD] }, timeoutAudio: { th: [NOBODY] } };
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'first', type: 'QUEUE', config: { queue: { value: SUPPORT_QUEUE }, waiting } },
      { nodeId: 'second', type: 'QUEUE', config: { queue: { value: BILLING_QUEUE }, waiting } },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [SORRY] } } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'first' } },
      {
        edgeId: 'e2',
        source: { nodeId: 'first', portId: 'overflow' },
        target: { nodeId: 'second' },
      },
      { edgeId: 'e3', source: { nodeId: 'first', portId: 'failed' }, target: { nodeId: 'sorry' } },
      { edgeId: 'e4', source: { nodeId: 'second', portId: 'failed' }, target: { nodeId: 'sorry' } },
    ],
    settings: { fallbackNodeId: 'sorry' },
  } as unknown as FlowDocumentV1;
}

function compile(doc: unknown = overflowFlow()): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

function enqueued(effects: readonly FlowEffect[]) {
  return effects.find((effect) => effect.type === 'enqueue') as Extract<
    FlowEffect,
    { type: 'enqueue' }
  >;
}

/** starts the run and lets the first queue take the call */
function waiting(compiled = compile()): { run: FlowRunState; effect: ReturnType<typeof enqueued> } {
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const effect = enqueued(started.effects);
  const result = step(
    compiled,
    started.run,
    { type: 'enqueue.result', token: effect.token, ok: true, queueId: SUPPORT_QUEUE },
    env,
  );
  return { run: result.run, effect };
}

test('#1372 6b a voice queue offers overflow, which may stay open; a chat queue does not have it', () => {
  const doc = mutable(overflowFlow());
  doc.edges = doc.edges.filter(
    (edge) => edge.source.portId !== 'overflow' && edge.source.nodeId !== 'second',
  );
  doc.nodes = doc.nodes.filter((node) => node.nodeId !== 'second');
  assert.deepEqual(
    compileFlow(doc).diagnostics.filter((d) => d.severity === 'error'),
    [],
    'an open overflow is the queue as before',
  );
  const chat = compileFlow({
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: SUPPORT_QUEUE } } },
      { nodeId: 'end', type: 'END', config: {} },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'q' } },
      { edgeId: 'e2', source: { nodeId: 'q', portId: 'failed' }, target: { nodeId: 'end' } },
      { edgeId: 'e3', source: { nodeId: 'q', portId: 'overflow' }, target: { nodeId: 'end' } },
    ],
    settings: { fallbackNodeId: 'q' },
  });
  assert.ok(chat.diagnostics.some((d) => d.code === 'PORT_UNKNOWN'));
});

test('#1372 6b with overflow connected the flow waits with the call', () => {
  const { run, effect } = waiting();
  // played only when the call cannot go back to its flow any more
  assert.deepEqual(effect.waiting?.timeoutClips, [NOBODY]);
  assert.equal(run.status, 'SUSPENDED');
  assert.equal(run.wait?.kind, 'QUEUED');
  assert.equal(run.outcome, null);
});

test('#1372 6b an open overflow hands the call over as before, closing message included', () => {
  const doc = mutable(overflowFlow());
  doc.edges = doc.edges.filter(
    (edge) => edge.source.portId !== 'overflow' && edge.source.nodeId !== 'second',
  );
  doc.nodes = doc.nodes.filter((node) => node.nodeId !== 'second');
  const { run, effect } = waiting(compile(doc));
  assert.deepEqual(effect.waiting?.timeoutClips, [NOBODY]);
  assert.equal(run.status, 'HANDED_OFF');
  assert.equal(run.outcome?.kind, 'QUEUED');
});

test('#1372 6b the wait running out sends the flow on by overflow; an Agent taking the call ends the run', () => {
  const compiled = compile();
  const { run } = waiting(compiled);
  const token = (run.wait as { token: string }).token;
  // a stale token changes nothing
  assert.equal(step(compiled, run, { type: 'queue.overflow', token: 'x' }, env).ignored, true);
  const overflow = step(compiled, run, { type: 'queue.overflow', token }, env);
  assert.equal(overflow.ignored, false);
  const next = enqueued(overflow.effects);
  assert.equal(next.queueId, BILLING_QUEUE, 'the second queue takes over');
  assert.deepEqual(
    overflow.run.trace
      .filter((entry) => entry.nodeId === 'first')
      .map((entry) => entry.port ?? entry.note),
    ['queued', 'overflow'],
  );
  const taken = step(compiled, run, { type: 'queue.taken', token }, env);
  assert.equal(taken.run.status, 'HANDED_OFF');
  assert.deepEqual(taken.run.outcome, { kind: 'QUEUED', nodeId: 'first', queueId: SUPPORT_QUEUE });
  // the caller hanging up while waiting abandons the run
  const left = step(compiled, run, { type: 'abandon' }, env);
  assert.equal(left.run.outcome?.kind, 'ABANDONED');
});
