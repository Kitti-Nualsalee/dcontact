/** #1248: the Console side of voice flows — defaults, the try-out call, and moving a flow between tenants. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { DtmfKey, FlowDocumentV1 } from '@d-contact/flow-engine';
import { sampleVoiceDocument } from './flows/e2e-flows-api.js';
import { PROMPT_GREETING_TH, PROMPT_MENU_TH } from './flows/e2e-prompts-api.js';
import { nodeKind, placeDiagnostics, type FlowT } from './flows/labels.js';
import { applyCommand, localDiagnostics } from './flows/model.js';
import {
  simAbandon,
  simCallState,
  simHearPrompt,
  simKey,
  simQueueAnswer,
  simStart,
  simTimeout,
  type SimSession,
  type SimSettings,
} from './flows/simulator.js';
import {
  buildExport,
  flowReferences,
  parseImport,
  remapReferences,
  suggestMapping,
} from './flows/transfer.js';

const settings: SimSettings = {
  language: 'th',
  channel: 'VOICE',
  entryPointId: 'number-1',
  customerName: '',
  callerNumber: '0812345678',
  dialedNumber: '021000011',
  promptDurationSec: { [PROMPT_GREETING_TH]: 3, [PROMPT_MENU_TH]: 12 },
  at: new Date('2026-12-15T03:00:00Z'),
  queueStatus: {},
};

function start(document: FlowDocumentV1 = sampleVoiceDocument): SimSession {
  const result = simStart(document, settings, []);
  assert.ok(result.ok);
  return (result as Extract<typeof result, { ok: true }>).session;
}
const press = (session: SimSession, keys: string) =>
  [...keys].reduce((current, key) => simKey(current, key as DtmfKey), session);
const kinds = (session: SimSession) => session.lines.map((line) => line.kind);

test('the sample voice flow compiles', () => {
  assert.deepEqual(localDiagnostics(sampleVoiceDocument).diagnostics, []);
});

test('new steps of a voice flow start with call settings and only miss what the designer picks', () => {
  let document = sampleVoiceDocument;
  for (const [nodeType, variant] of [
    ['PLAY', undefined],
    ['COLLECT', 'MENU'],
    ['COLLECT', 'DIGITS'],
    ['QUEUE', undefined],
    ['END', undefined],
  ] as const)
    document = applyCommand(document, { type: 'ADD_NODE', nodeType, variant });
  const added = document.nodes.slice(sampleVoiceDocument.nodes.length);
  assert.deepEqual(added.map(nodeKind), [
    'PLAY_AUDIO',
    'COLLECT_MENU',
    'COLLECT_DIGITS',
    'QUEUE',
    'END',
  ]);
  const { byNode } = localDiagnostics(document);
  const codes = (index: number) =>
    new Set(
      (byNode.get(added[index]!.nodeId) ?? [])
        .filter((d) => !['PORT_UNCONNECTED', 'NODE_UNREACHABLE'].includes(d.code))
        .map((d) => d.code),
    );
  assert.deepEqual([...codes(0)], ['AUDIO_MISSING']);
  assert.deepEqual([...codes(1)], ['AUDIO_MISSING']);
  assert.deepEqual([...codes(2)].sort(), ['AUDIO_MISSING', 'VARIABLE_UNDECLARED']);
  assert.deepEqual([...codes(3)], ['CONFIG_INVALID']);
  assert.deepEqual([...codes(4)], []);
});

test('a call goes past a prompt that takes no keys and stops at the menu', () => {
  const session = start();
  assert.deepEqual(kinds(session), ['play', 'play']);
  assert.equal(simCallState(session), 'PROMPT');
  assert.equal(session.clock.getTime() - settings.at.getTime(), 3_000);
  const heard = simHearPrompt(session);
  assert.equal(simCallState(heard), 'KEYS');
  assert.equal(heard.clock.getTime() - settings.at.getTime(), 15_000);
});

test('menu key, a number ended by its key, then the queue with its waiting rules', () => {
  const session = press(start(), '11234#');
  assert.equal(session.run.vars.memberNo, '1234');
  const line = session.lines.at(-1)!;
  assert.equal(line.kind, 'enqueue');
  assert.equal(line.kind === 'enqueue' && line.waiting?.maxWaitSec, 300);
  assert.equal(simCallState(session), null);
  assert.equal(simQueueAnswer(session, 'primary').run.outcome?.kind, 'QUEUED');
  assert.equal(simQueueAnswer(session, 'failed').run.outcome?.kind, 'ENDED');
});

test('a pause after the last key completes the number without counting as silence', () => {
  const session = simTimeout(press(start(), '112345'));
  assert.equal(session.run.vars.memberNo, '12345');
  assert.ok(!kinds(session).includes('timeout'));
});

test('a caller who presses nothing is asked again, then the timeout exit is taken', () => {
  let session = simTimeout(simHearPrompt(start()));
  assert.equal(simCallState(session), 'PROMPT');
  session = simTimeout(simHearPrompt(session));
  assert.equal(session.run.outcome?.kind, 'ENDED');
  assert.equal(kinds(session).filter((kind) => kind === 'timeout').length, 2);
  assert.equal(simAbandon(start()).run.outcome?.kind, 'ABANDONED');
});

test('a prompt that can be skipped waits for the tester', () => {
  const document: FlowDocumentV1 = {
    ...sampleVoiceDocument,
    nodes: sampleVoiceDocument.nodes.map((node) =>
      node.nodeId === 'greet' && node.type === 'PLAY' && node.config.audio
        ? { ...node, config: { ...node.config, interruptible: true } }
        : node,
    ),
  };
  const session = start(document);
  assert.deepEqual(kinds(session), ['play']);
  // the key skips the greeting and answers the menu
  assert.equal(simKey(session, '0').enqueue !== null, true);
});

test('export names prompt files and import maps them by name and language', () => {
  const file = buildExport({
    name: 'Main line',
    description: '',
    version: 1,
    document: sampleVoiceDocument,
    queues: [],
    businessHours: [],
    prompts: [{ id: PROMPT_GREETING_TH, name: 'Greeting' }],
  });
  const text = JSON.stringify(file);
  const parsed = parseImport(text, text.length);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.file.flow.family, 'VOICE');
  const refs = flowReferences(parsed.file.document, parsed.file.references);
  const greeting = refs.find((ref) => ref.id === PROMPT_GREETING_TH)!;
  assert.deepEqual([greeting.kind, greeting.name, greeting.language], ['prompt', 'Greeting', 'th']);
  const mapping = suggestMapping(refs, {
    queues: [],
    businessHours: [],
    prompts: [
      { id: 'new-en', name: 'greeting', language: 'en' },
      { id: 'new-th', name: 'greeting', language: 'th' },
    ],
  });
  assert.equal(mapping.get(`prompt:${PROMPT_GREETING_TH}`), 'new-th');
  const moved = remapReferences(
    sampleVoiceDocument,
    new Map([[`prompt:${PROMPT_GREETING_TH}`, 'new-th']]),
  );
  const greet = moved.nodes.find((node) => node.nodeId === 'greet')!;
  assert.deepEqual(greet.type === 'PLAY' && greet.config.audio?.th, ['new-th']);
  assert.equal(
    flowReferences(sampleVoiceDocument).some((ref) => ref.id === 'new-th'),
    false,
  );
});

test('import refuses an unknown family and a step without settings', () => {
  const base = { format: 'D_CONTACT_FLOW_EXPORT_V1', document: sampleVoiceDocument };
  const problem = (document: unknown) => {
    const text = JSON.stringify({ ...base, document });
    const parsed = parseImport(text, text.length);
    return parsed.ok ? null : parsed.problem;
  };
  assert.equal(problem({ ...sampleVoiceDocument, family: 'FAX' }), 'family');
  assert.equal(
    problem({ ...sampleVoiceDocument, nodes: [{ nodeId: 'a', type: 'PLAY' }] }),
    'schema',
  );
});

test('a sensitive variable shown to the agent is named as the problem', () => {
  const document = {
    ...sampleVoiceDocument,
    variables: sampleVoiceDocument.variables.map((variable) =>
      variable.key === 'memberNo' ? { ...variable, sensitive: true, showToAgent: true } : variable,
    ),
  };
  const t = ((key: string, values?: { name?: string }) =>
    `${key}|${values?.name ?? ''}`) as unknown as FlowT;
  const texts = placeDiagnostics(t, document, localDiagnostics(document).diagnostics, 'en').map(
    ({ text }) => text,
  );
  const { label, key } = document.variables.find((variable) => variable.key === 'memberNo')!;
  assert.deepEqual(texts, [`diag.VARIABLE_SENSITIVE_SHOWN|${label ?? key}`]);
});
