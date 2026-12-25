import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import { isTerminal, startRun, step, type FlowEffect } from './engine.js';

const clip = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CONNECTING = clip(1);
const SORRY = clip(2);
const NOW = new Date('2026-12-25T03:00:00.000Z');
const env = { now: NOW, promptDurationSec: { [CONNECTING]: 3, [SORRY]: 2 } };

/** transfer to 021000011 (30 s) → failed: sorry */
function transferFlow(config: Record<string, unknown> = {}): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'out',
        type: 'TRANSFER',
        config: { audio: { th: [CONNECTING] }, number: '021000011', ringSec: 30, ...config },
      },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [SORRY] } } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'out' } },
      { edgeId: 'e2', source: { nodeId: 'out', portId: 'failed' }, target: { nodeId: 'sorry' } },
    ],
    settings: { fallbackNodeId: 'sorry' },
  } as unknown as FlowDocumentV1;
}

function compile(doc = transferFlow()): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

const asked = (effects: readonly FlowEffect[]) =>
  effects.find((effect) => effect.type === 'transfer') as Extract<FlowEffect, { type: 'transfer' }>;
const played = (effects: readonly FlowEffect[]) =>
  effects.filter((e) => e.type === 'play').map((e) => (e as { clips: readonly string[] }).clips);

test('#1372 6d a transfer is voice only, to a number an outside call may dial, ringing in range', () => {
  const compiled = compile();
  assert.ok(compiled.references.promptAssetIds?.includes(CONNECTING));
  assert.equal(compileFlow({ ...transferFlow(), family: 'CHAT' }).ok, false);
  for (const number of ['1234', '0012345678', '+0123456789', '{{vars.number}}', 21000011]) {
    const bad = compileFlow(transferFlow({ number }));
    assert.ok(
      bad.diagnostics.some((d) => d.code === 'CONFIG_INVALID' && d.path?.endsWith('.number')),
      String(number),
    );
  }
  for (const ringSec of [9, 61, 20.5]) {
    const bad = compileFlow(transferFlow({ ringSec }));
    assert.ok(
      bad.diagnostics.some((d) => d.code === 'CONFIG_INVALID' && d.path?.endsWith('.ringSec')),
      String(ringSec),
    );
  }
  compile(transferFlow({ number: '+6621000011', audio: undefined }));
});

test('#1372 6d an answered transfer ends the flow as TRANSFERRED; one not answered goes on by failed', () => {
  const compiled = compile();
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const effect = asked(started.effects);
  assert.deepEqual(effect.clips, [CONNECTING]);
  assert.equal(effect.number, '021000011');
  assert.equal(effect.ringSec, 30);
  assert.equal(started.run.wait?.kind, 'TRANSFER');
  const done = step(
    compiled,
    started.run,
    { type: 'transfer.result', token: effect.token, ok: true },
    env,
  );
  assert.ok(isTerminal(done.run));
  assert.equal(done.run.status, 'HANDED_OFF');
  assert.deepEqual(done.run.outcome, { kind: 'TRANSFERRED', nodeId: 'out', number: '021000011' });
  assert.deepEqual(done.effects, [], 'nothing is played over the joined call');
  const busy = step(
    compiled,
    started.run,
    { type: 'transfer.result', token: effect.token, ok: false, reason: 'NOT_ANSWERED' },
    env,
  );
  assert.deepEqual(played(busy.effects), [[SORRY]]);
  assert.ok(busy.run.trace.some((entry) => entry.note === 'transfer-failed:NOT_ANSWERED'));
  const other = step(
    compiled,
    started.run,
    { type: 'transfer.result', token: 'w9.9', ok: true },
    env,
  );
  assert.equal(other.ignored, true);
});

test('#1372 6d a result that never comes is the step failing once prompt, ringing and margin are over', () => {
  const compiled = compile();
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const wait = started.run.wait as { token: string; expiresAt: string };
  // 3 s prompt + 30 s ringing + 30 s margin
  assert.equal(new Date(wait.expiresAt).getTime() - NOW.getTime(), 63_000);
  const late = step(
    compiled,
    started.run,
    { type: 'timer', token: wait.token },
    { ...env, now: new Date(wait.expiresAt) },
  );
  assert.ok(late.run.trace.some((entry) => entry.note === 'transfer-lost'));
  assert.deepEqual(played(late.effects), [[SORRY]]);
});
