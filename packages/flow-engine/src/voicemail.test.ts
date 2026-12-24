import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import type { FlowDocumentV1 } from './document.js';
import { startRun, step, type FlowEffect } from './engine.js';
import { SUPPORT_QUEUE } from './fixtures.js';

const clip = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LEAVE = clip(1);
const THANKS = clip(2);
const SORRY = clip(3);
const NOW = new Date('2026-12-24T03:00:00.000Z');
const env = { now: NOW, promptDurationSec: { [LEAVE]: 4, [THANKS]: 2, [SORRY]: 2 } };

/** voicemail (60 s) → recorded: thanks / failed: sorry */
function voicemailFlow(config: Record<string, unknown> = {}): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'VOICE',
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'vm',
        type: 'VOICEMAIL',
        config: { audio: { th: [LEAVE] }, maxSec: 60, queueId: SUPPORT_QUEUE, ...config },
      },
      { nodeId: 'thanks', type: 'END', config: { audio: { th: [THANKS] } } },
      { nodeId: 'sorry', type: 'END', config: { audio: { th: [SORRY] } } },
    ],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'vm' } },
      { edgeId: 'e2', source: { nodeId: 'vm', portId: 'recorded' }, target: { nodeId: 'thanks' } },
      { edgeId: 'e3', source: { nodeId: 'vm', portId: 'failed' }, target: { nodeId: 'sorry' } },
    ],
    settings: { fallbackNodeId: 'sorry' },
  } as unknown as FlowDocumentV1;
}

function compile(doc = voicemailFlow()): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

const asked = (effects: readonly FlowEffect[]) =>
  effects.find((effect) => effect.type === 'voicemail') as Extract<
    FlowEffect,
    { type: 'voicemail' }
  >;
const played = (effects: readonly FlowEffect[]) =>
  effects.filter((e) => e.type === 'play').map((e) => (e as { clips: readonly string[] }).clips);

test('#1372 6c a voicemail step is voice only, names its queue and keeps the length in range', () => {
  const compiled = compile();
  assert.ok(compiled.references.queueIds.includes(SUPPORT_QUEUE));
  assert.ok(compiled.references.promptAssetIds?.includes(LEAVE));
  const chat = { ...voicemailFlow(), family: 'CHAT' };
  assert.equal(compileFlow(chat).ok, false);
  for (const maxSec of [4, 181, 30.5]) {
    const bad = compileFlow(voicemailFlow({ maxSec }));
    assert.ok(
      bad.diagnostics.some((d) => d.code === 'CONFIG_INVALID' && d.path?.endsWith('.maxSec')),
      String(maxSec),
    );
  }
  // the prompt may be left out: the tone alone asks for the message
  compile(voicemailFlow({ audio: undefined }));
});

test('#1372 6c the host records the message and the flow goes on by recorded or failed', () => {
  const compiled = compile();
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const effect = asked(started.effects);
  assert.deepEqual(effect.clips, [LEAVE]);
  assert.equal(effect.maxSec, 60);
  assert.equal(effect.queueId, SUPPORT_QUEUE);
  assert.equal(started.run.wait?.kind, 'VOICEMAIL');
  // a key while recording ends the recording on the line; the flow waits for the host
  const key = step(compiled, started.run, { type: 'digit', inputId: 'k1', digit: '#' }, env);
  assert.equal(key.ignored, true);
  const kept = step(
    compiled,
    started.run,
    { type: 'voicemail.result', token: effect.token, ok: true },
    env,
  );
  assert.deepEqual(played(kept.effects), [[THANKS]]);
  assert.ok(kept.run.trace.some((entry) => entry.note === 'voicemail-kept'));
  const empty = step(
    compiled,
    started.run,
    { type: 'voicemail.result', token: effect.token, ok: false, reason: 'EMPTY' },
    env,
  );
  assert.deepEqual(played(empty.effects), [[SORRY]]);
  assert.ok(empty.run.trace.some((entry) => entry.note === 'voicemail-failed:EMPTY'));
});

test('#1372 6c a result that never comes is the step failing once prompt, message and margin are over', () => {
  const compiled = compile();
  const started = startRun(compiled, { language: 'th', system: { channel: 'VOICE' } }, env);
  const wait = started.run.wait as { token: string; expiresAt: string };
  // 4 s prompt + 60 s message + 30 s margin
  assert.equal(new Date(wait.expiresAt).getTime() - NOW.getTime(), 94_000);
  const early = step(compiled, started.run, { type: 'timer', token: wait.token }, env);
  assert.equal(early.ignored, true);
  const late = step(
    compiled,
    started.run,
    { type: 'timer', token: wait.token },
    { ...env, now: new Date(wait.expiresAt) },
  );
  assert.ok(late.run.trace.some((entry) => entry.note === 'voicemail-lost'));
  assert.deepEqual(played(late.effects), [[SORRY]]);
});
