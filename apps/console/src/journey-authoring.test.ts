import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JOURNEY_INTERACTION_OUTCOME_TYPES,
  INTERACTION_OUTCOME_CODES as CONTRACT_OUTCOME_CODES,
  JOURNEY_NODE_PORTS,
  JOURNEY_RESTRICTED_NODE_TYPES,
  JOURNEY_RUNTIME_NODE_TYPES,
  JOURNEY_TRIGGER_NODE_TYPES,
  type AuthoringDocumentV1,
} from '@d-contact/cxa-contracts';
import type { JourneySnapshot } from './journey-authoring/api.js';
import {
  AuthoringCommandRejected,
  INTERACTION_OUTCOME_TYPES,
  INTERACTION_OUTCOME_CODES,
  NODE_OUTPUT_PORTS,
  RESTRICTED_NODE_TYPES,
  RUNTIME_NODE_TYPES,
  TRIGGER_NODE_TYPES,
  applyCommand,
  blankDocument,
  changedNodeIds,
  edgeFrom,
  outlineOrder,
  replay,
  type AuthoringCommand,
} from './journey-authoring/model.js';
import {
  clearRecovery,
  editorDocument,
  editorReducer,
  initialEditorState,
  loadRecovery,
  recoveryKey,
  saveRecovery,
} from './journey-authoring/state.js';

const base = () =>
  blankDocument({
    name: 'synthetic',
    eventType: 'invoice.overdue',
    senderIdentityId: 'sender-1',
    purpose: 'SERVICE',
  });

const addAfter = (nodeId: string, portId: 'start' | 'next', newNode: string): AuthoringCommand => ({
  kind: 'ADD_NODE',
  nodeId: newNode,
  nodeType: 'SEND',
  edgeIds: [`edge-${newNode}-a`, `edge-${newNode}-b`],
  after: { nodeId, portId },
});

function snapshot(document: AuthoringDocumentV1, revision = 1): JourneySnapshot {
  return {
    head: {
      journeyId: 'j-1',
      name: document.settings.name,
      ownerTeamId: 'team-1',
      lifecycle: 'DRAFT_ONLY',
      version: revision,
      currentDraftRevision: revision,
      currentDraftDigest: 'a'.repeat(64),
      activeVersion: null,
      activeRuntimeHash: null,
    },
    draft: { revision, digest: 'a'.repeat(64), basePublishedVersion: null, document },
    review: null,
    permissions: { edit: true, review: true, publish: true },
    templateNotices: [],
  };
}

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

test('J5.6 every Console node/port constant matches the contracts', () => {
  assert.deepEqual([...TRIGGER_NODE_TYPES], [...JOURNEY_TRIGGER_NODE_TYPES]);
  assert.deepEqual([...RUNTIME_NODE_TYPES], [...JOURNEY_RUNTIME_NODE_TYPES]);
  assert.deepEqual([...RESTRICTED_NODE_TYPES], [...JOURNEY_RESTRICTED_NODE_TYPES]);
  assert.deepEqual(INTERACTION_OUTCOME_TYPES, [...JOURNEY_INTERACTION_OUTCOME_TYPES]);
  assert.deepEqual(
    INTERACTION_OUTCOME_CODES,
    Object.fromEntries(
      Object.entries(CONTRACT_OUTCOME_CODES).map(([type, codes]) => [type, [...codes]]),
    ),
  );
  for (const [type, ports] of Object.entries(JOURNEY_NODE_PORTS)) {
    assert.deepEqual(
      [...NODE_OUTPUT_PORTS[type as keyof typeof NODE_OUTPUT_PORTS]],
      Object.keys(ports.outputs),
      type,
    );
  }
});

test('J5.6 inserting a step after a port keeps the original wiring complete, and connect replaces the existing edge of the port', () => {
  const inserted = applyCommand(base(), addAfter('trigger', 'start', 'send-1'));
  assert.equal(edgeFrom(inserted, 'trigger', 'start')?.target.nodeId, 'send-1');
  assert.equal(edgeFrom(inserted, 'send-1', 'next')?.target.nodeId, 'done');
  assert.deepEqual(outlineOrder(inserted), ['trigger', 'send-1', 'done']);
  assert.ok(inserted.layout.nodes['send-1']);

  const rewired = applyCommand(inserted, {
    kind: 'CONNECT',
    edgeId: 'edge-direct',
    source: { nodeId: 'trigger', portId: 'start' },
    targetNodeId: 'done',
  });
  assert.equal(rewired.edges.filter((edge) => edge.source.nodeId === 'trigger').length, 1);
  assert.deepEqual(outlineOrder(rewired), ['trigger', 'done', 'send-1']);

  assert.throws(
    () =>
      applyCommand(inserted, {
        kind: 'CONNECT',
        edgeId: 'x',
        source: { nodeId: 'send-1', portId: 'next' },
        targetNodeId: 'trigger',
      }),
    AuthoringCommandRejected,
  );
  assert.throws(
    () => applyCommand(inserted, { kind: 'DELETE_NODE', nodeId: 'trigger' }),
    AuthoringCommandRejected,
  );
  const deleted = applyCommand(inserted, { kind: 'DELETE_NODE', nodeId: 'send-1' });
  assert.equal(deleted.edges.length, 0);
  assert.equal(deleted.layout.nodes['send-1'], undefined);
});

test('#1067 inserting between two nodes pushes the lower nodes down instead of stacking on them', () => {
  const inserted = applyCommand(base(), addAfter('trigger', 'start', 'send-1'));
  assert.deepEqual(inserted.layout.nodes['send-1'], { x: 80, y: 180 });
  assert.deepEqual(inserted.layout.nodes.done, { x: 80, y: 320 });
  assert.deepEqual(inserted.layout.nodes.trigger, { x: 80, y: 40 });
});

test('#1067 a blank journey can start from an interaction outcome', () => {
  const document = blankDocument({
    name: 'follow-up',
    eventType: 'case.resolved',
    senderIdentityId: 'sender-1',
    purpose: 'SERVICE',
    trigger: {
      kind: 'INTERACTION_OUTCOME',
      outcomeType: 'INTERACTION_DISPOSITION_RECORDED',
      outcomeCode: 'FOLLOW_UP_REQUIRED',
    },
  });
  assert.deepEqual(document.trigger, {
    nodeId: 'trigger',
    type: 'INTERACTION_OUTCOME_TRIGGER',
    config: {
      outcomeType: 'INTERACTION_DISPOSITION_RECORDED',
      outcomeCode: 'FOLLOW_UP_REQUIRED',
      coalescingPolicy: 'PER_LOGICAL_OUTCOME',
    },
  });
  assert.deepEqual(document.settings.goal, { kind: 'EVENT', eventType: 'case.resolved' });
});

test('J5.6 an unknown node is read-only: it cannot be edited/deleted and its original source stays intact', () => {
  const legacy: AuthoringDocumentV1 = {
    ...base(),
    nodes: [
      ...base().nodes,
      { nodeId: 'future', type: 'UNSUPPORTED', sourceType: 'AI_STEP', source: { secret: 'keep' } },
    ],
  };
  for (const command of [
    { kind: 'DELETE_NODE', nodeId: 'future' },
    { kind: 'SET_LABEL', nodeId: 'future', label: 'x' },
    { kind: 'SET_CONFIG', nodeId: 'future', key: 'reason', value: 'x' },
  ] as AuthoringCommand[]) {
    assert.throws(() => applyCommand(legacy, command), AuthoringCommandRejected);
  }
  assert.deepEqual(legacy.nodes.at(-1), {
    nodeId: 'future',
    type: 'UNSUPPORTED',
    sourceType: 'AI_STEP',
    source: { secret: 'keep' },
  });
});

test('J5.6 reducer: canvas/outline use one command log, and undo/redo and keep-copy drop only what is unusable', () => {
  let state = initialEditorState(snapshot(base()));
  state = editorReducer(state, {
    type: 'COMMAND',
    command: addAfter('trigger', 'start', 'send-1'),
  });
  assert.equal(state.selectedNodeId, 'send-1');
  state = editorReducer(state, {
    type: 'COMMAND',
    command: { kind: 'SET_CONFIG', nodeId: 'send-1', key: 'contentRef', value: 'content-a' },
  });
  state = editorReducer(state, {
    type: 'COMMAND',
    command: { kind: 'DELETE_NODE', nodeId: 'trigger' },
  });
  assert.equal(state.rejected, 'TRIGGER_REQUIRED');
  assert.equal(state.commands.length, 2);

  state = editorReducer(state, { type: 'UNDO' });
  assert.equal(state.commands.length, 1);
  state = editorReducer(state, { type: 'REDO' });
  const document = editorDocument(state);
  assert.deepEqual(document, replay(base(), state.commands));
  const send = document.nodes.find((node) => node.nodeId === 'send-1');
  assert.equal((send as { config: { contentRef: string } }).config.contentRef, 'content-a');

  // the server has a new revision that removed done: commands still usable are kept, unusable ones are counted and dropped
  const latest: AuthoringDocumentV1 = { ...base(), nodes: [], edges: [], layout: { nodes: {} } };
  const conflicted = editorReducer(state, { type: 'CONFLICT', latest: snapshot(latest, 2) });
  assert.ok(conflicted.conflict);
  const kept = editorReducer(conflicted, {
    type: 'SNAPSHOT',
    snapshot: snapshot(latest, 2),
    keepCommands: true,
  });
  assert.equal(kept.conflict, null);
  assert.equal(kept.commands.length, 2);
  assert.equal(kept.dropped, 0);
  assert.deepEqual(changedNodeIds(latest, editorDocument(kept)), ['trigger', 'send-1']);
  const reloaded = editorReducer(conflicted, { type: 'SNAPSHOT', snapshot: snapshot(latest, 2) });
  assert.equal(reloaded.commands.length, 0);
});

test('U1.7 reducer: a validate that finds no errors counts as checked, until the document is edited or a new snapshot is loaded', () => {
  let state = initialEditorState(snapshot(base()));
  assert.equal(state.checked, false);
  state = editorReducer(state, { type: 'DIAGNOSTICS', diagnostics: [] });
  assert.equal(state.checked, true);
  state = editorReducer(state, {
    type: 'COMMAND',
    command: addAfter('trigger', 'start', 'send-1'),
  });
  assert.equal(state.checked, false);
  state = editorReducer(state, { type: 'DIAGNOSTICS', diagnostics: [] });
  state = editorReducer(state, { type: 'UNDO' });
  assert.equal(state.checked, false);
  state = editorReducer(state, { type: 'DIAGNOSTICS', diagnostics: [] });
  state = editorReducer(state, { type: 'SNAPSHOT', snapshot: snapshot(base(), 2) });
  assert.equal(state.checked, false);
});

test('J5.6 session recovery binds scope/resource/base revision and can clear the whole scope', () => {
  const storage = new MemoryStorage();
  const key = recoveryKey('tenant-a:session-1', 'j-1', 3);
  const commands: AuthoringCommand[] = [addAfter('trigger', 'start', 'send-1')];
  saveRecovery(storage, key, commands);
  assert.deepEqual(loadRecovery(storage, key), commands);
  assert.equal(loadRecovery(storage, recoveryKey('tenant-a:session-1', 'j-1', 4)), null);
  assert.equal(loadRecovery(storage, recoveryKey('tenant-b:session-1', 'j-1', 3)), null);

  storage.setItem(recoveryKey('tenant-a:session-1', 'j-2', 1), '{"version":1,"commands":[{}]}');
  assert.equal(loadRecovery(storage, recoveryKey('tenant-a:session-1', 'j-2', 1)), null);
  saveRecovery(storage, recoveryKey('tenant-b:session-1', 'j-9', 1), commands);
  clearRecovery(storage, 'tenant-a:session-1');
  assert.equal(storage.getItem(key), null);
  assert.ok(storage.getItem(recoveryKey('tenant-b:session-1', 'j-9', 1)));
  saveRecovery(storage, key, []);
  assert.equal(storage.getItem(key), null);
});

test('D1.14 server time that cannot be parsed shows the raw value instead of throwing an error for the whole page', async () => {
  const { createFormatters } = await import('@d-contact/i18n');
  const { serverTime } = await import('./journey-authoring/server-time.js');
  const formatters = createFormatters({ locale: 'th', timeZone: 'Asia/Bangkok' });
  assert.equal(serverTime(formatters, '2026-09-22T01:00:00.000Z'), '22 ก.ย. 2569 08:00'); // allow-thai: Thai Buddhist-calendar formatter output
  assert.equal(serverTime(formatters, 'not-a-date'), 'not-a-date');
  assert.equal(serverTime(formatters, ''), '');
});

test('#1071 changing the outcome type drops a code of the previous type in the same command', () => {
  const outcome = (config: Record<string, unknown>) =>
    ({
      ...base(),
      trigger: { nodeId: 'trigger', type: 'INTERACTION_OUTCOME_TRIGGER', config },
    }) as unknown as AuthoringDocumentV1;
  const setType = (config: Record<string, unknown>, value: string) =>
    applyCommand(outcome(config), {
      kind: 'SET_CONFIG',
      nodeId: 'trigger',
      key: 'outcomeType',
      value,
    }).trigger.config;
  assert.deepEqual(
    setType(
      {
        outcomeType: 'INTERACTION_DISPOSITION_RECORDED',
        outcomeCode: 'CALLBACK_REQUESTED',
        coalescingPolicy: 'PER_LOGICAL_OUTCOME',
      },
      'INTERACTION_ABANDONED',
    ),
    { outcomeType: 'INTERACTION_ABANDONED', coalescingPolicy: 'PER_LOGICAL_OUTCOME' },
  );
  // a code that still belongs to the type is kept
  assert.deepEqual(
    setType(
      { outcomeType: 'INTERACTION_ABANDONED', outcomeCode: 'ABANDONED' },
      'INTERACTION_ABANDONED',
    ),
    { outcomeType: 'INTERACTION_ABANDONED', outcomeCode: 'ABANDONED' },
  );
});
