import assert from 'node:assert/strict';
import test from 'node:test';
import { sampleDocument } from './flows/e2e-flows-api.js';
import {
  buildExport,
  exportFileName,
  flowReferences,
  freeName,
  parseImport,
  remapReferences,
  suggestMapping,
} from './flows/transfer.js';

const NEW_QUEUE = '99999999-9999-4999-8999-999999999999';

test('export carries reference names and parses back', () => {
  const refs = flowReferences(sampleDocument);
  assert.ok(refs.length > 0);
  const file = buildExport({
    name: 'Support',
    description: '',
    version: 3,
    document: sampleDocument,
    queues: refs.filter((r) => r.kind === 'queue').map((r) => ({ id: r.id, name: `Q ${r.id}` })),
    businessHours: [],
  });
  const text = JSON.stringify(file);
  const parsed = parseImport(text, text.length);
  assert.ok(parsed.ok);
  if (parsed.ok) assert.equal(parsed.file.flow.version, 3);
  assert.equal(exportFileName('a/b: c', 2), 'flow-a-b-c-v2.json');
});

test('import refuses files that are not flows', () => {
  assert.deepEqual(parseImport('{', 1), { ok: false, problem: 'notJson' });
  assert.deepEqual(parseImport('{}', 2), { ok: false, problem: 'format' });
  assert.deepEqual(parseImport('{}', 10_000_000), { ok: false, problem: 'tooLarge' });
});

test('mapping by name and remapping queues', () => {
  const queue = flowReferences(sampleDocument).find((r) => r.kind === 'queue')!;
  const named = [{ ...queue, name: 'Billing  Team' }];
  const mapping = suggestMapping(named, {
    queues: [{ id: NEW_QUEUE, name: 'billing team' }],
    businessHours: [],
  });
  assert.equal(mapping.get(`queue:${queue.id}`), NEW_QUEUE);
  const moved = remapReferences(sampleDocument, new Map([[`queue:${queue.id}`, NEW_QUEUE]]));
  assert.ok(flowReferences(moved).some((r) => r.id === NEW_QUEUE));
  assert.ok(!flowReferences(moved).some((r) => r.id === queue.id));
  assert.ok(
    flowReferences(sampleDocument).some((r) => r.id === queue.id),
    'original untouched',
  );
});

test('free names', () => {
  assert.equal(freeName('A', ['a', 'A (2)']), 'A (3)');
  assert.equal(freeName('B', ['a']), 'B');
});
