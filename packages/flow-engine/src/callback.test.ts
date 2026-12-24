import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import { startRun, step, type FlowEffect } from './engine.js';
import { SUPPORT_QUEUE } from './fixtures.js';

const clip = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BOOKED = clip(1);
const SORRY = clip(2);
const NOW = new Date('2026-12-24T03:00:00.000Z');
const env = { now: NOW, promptDurationSec: { [BOOKED]: 3, [SORRY]: 3 } };

/** callback → scheduled: "we will call you" / failed: queue */
function callbackFlow(family: 'VOICE' | 'CHAT' = 'VOICE'): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family,
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'book', type: 'CALLBACK', config: { queueId: SUPPORT_QUEUE } },
      { nodeId: 'booked', type: 'END', config: { audio: { th: [BOOKED] } } },
      {
        nodeId: 'wait',
        type: 'QUEUE',
        config: { queue: { value: SUPPORT_QUEUE }, waiting: { maxWaitSec: 60 } },
      },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [SORRY] } } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'book' } },
      {
        edgeId: 'e2',
        source: { nodeId: 'book', portId: 'scheduled' },
        target: { nodeId: 'booked' },
      },
      { edgeId: 'e3', source: { nodeId: 'book', portId: 'failed' }, target: { nodeId: 'wait' } },
      { edgeId: 'e4', source: { nodeId: 'wait', portId: 'failed' }, target: { nodeId: 'sorry' } },
    ],
    settings: { fallbackNodeId: 'sorry' },
  } as unknown as FlowDocumentV1;
}

function compile(): CompiledFlowV1 {
  const result = compileFlow(callbackFlow());
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

function asked(effects: readonly FlowEffect[]) {
  return effects.find((effect) => effect.type === 'callback') as Extract<
    FlowEffect,
    { type: 'callback' }
  >;
}

test('#1372 6c a callback step is voice only and names its queue', () => {
  const compiled = compile();
  assert.ok(compiled.references.queueIds.includes(SUPPORT_QUEUE));
  const chat = compileFlow(callbackFlow('CHAT'));
  assert.equal(chat.ok, false);
  const doc = callbackFlow() as unknown as { nodes: { config: { queueId?: string } }[] };
  doc.nodes[0]!.config.queueId = 'not-a-queue';
  const bad = compileFlow(doc);
  assert.ok(bad.diagnostics.some((d) => d.code === 'CONFIG_INVALID' && d.nodeId === 'book'));
});

test('#1372 6c the host books the callback and the flow goes on by scheduled', () => {
  const compiled = compile();
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const effect = asked(started.effects);
  assert.equal(effect.queueId, SUPPORT_QUEUE);
  assert.equal(started.run.wait?.kind, 'CALLBACK');
  // an answer for another request is not this one
  assert.equal(
    step(compiled, started.run, { type: 'callback.result', token: 'other', ok: true }, env).ignored,
    true,
  );
  const booked = step(
    compiled,
    started.run,
    { type: 'callback.result', token: effect.token, ok: true },
    env,
  );
  assert.deepEqual(
    booked.effects
      .filter((e) => e.type === 'play')
      .map((e) => (e as { clips: readonly string[] }).clips),
    [[BOOKED]],
  );
  assert.ok(booked.run.trace.some((entry) => entry.note === 'callback-booked'));
});

test('#1372 6c a callback that cannot be booked takes failed and keeps the reason', () => {
  const compiled = compile();
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const failed = step(
    compiled,
    started.run,
    {
      type: 'callback.result',
      token: asked(started.effects).token,
      ok: false,
      reason: 'NO_NUMBER',
    },
    env,
  );
  assert.ok(failed.effects.some((effect) => effect.type === 'enqueue'));
  assert.ok(failed.run.trace.some((entry) => entry.note === 'callback-failed:NO_NUMBER'));
});
