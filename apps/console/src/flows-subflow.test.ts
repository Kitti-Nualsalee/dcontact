import assert from 'node:assert/strict';
import test from 'node:test';
import { type FlowDocumentV1 } from '@d-contact/flow-engine';
import { nodeSummary, portLabel } from './flows/labels.js';
import { applyCommand, contractRole, defaultNode, paletteFor } from './flows/model.js';
import {
  simAnswer,
  simLink,
  simStart,
  simSubflowId,
  simTrail,
  simVariables,
  type SimSettings,
} from './flows/simulator.js';

const VERIFY = 'aaaaaaaa-0000-4000-8000-000000000002';
const QUEUE = '11111111-1111-4111-8111-111111111111';
const t = ((key: string, values?: Record<string, unknown>) =>
  values ? `${key}:${JSON.stringify(values)}` : key) as never;

const edge = (from: string, port: string, to: string) => ({
  edgeId: `${from}-${port}`,
  source: { nodeId: from, portId: port },
  target: { nodeId: to },
});

/** main: verify (name → name; verified → ok) → queue */
function mainFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'name', type: 'string', defaultValue: 'Bob' },
      { key: 'ok', type: 'boolean' },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'verify',
        type: 'SUBFLOW',
        config: {
          flowId: VERIFY,
          inputs: [{ key: 'name', source: { var: 'name' } }],
          outputs: [{ key: 'verified', var: 'ok' }],
        },
      },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: QUEUE } } },
      { nodeId: 'bye', type: 'END', config: { text: { en: 'Bye' } } },
    ],
    edges: [
      edge('start', 'next', 'verify'),
      edge('verify', 'done', 'q'),
      edge('q', 'failed', 'bye'),
    ],
    settings: { fallbackNodeId: 'bye' },
  } as unknown as FlowDocumentV1;
}

/** verify: hello {{name}} → ask code → verified := true → thanks (returns) */
function verifyFlow(): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    kind: 'SUBFLOW',
    contract: { inputs: [{ key: 'name', required: true }], outputs: [{ key: 'verified' }] },
    variables: [
      { key: 'name', type: 'string' },
      { key: 'verified', type: 'boolean', defaultValue: false },
      { key: 'code', type: 'string', sensitive: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      { nodeId: 'hello', type: 'PLAY', config: { text: { en: 'Hello {{vars.name}}' } } },
      {
        nodeId: 'ask',
        type: 'COLLECT',
        config: {
          mode: 'TEXT',
          prompt: { en: 'Your code?' },
          assign: 'code',
          timeoutSec: 60,
          maxAttempts: 1,
        },
      },
      {
        nodeId: 'mark',
        type: 'SETVAR',
        config: { assignments: [{ var: 'verified', value: { value: true } }] },
      },
      { nodeId: 'thanks', type: 'END', config: { text: { en: 'Thanks' } } },
    ],
    edges: [
      edge('start', 'next', 'hello'),
      edge('hello', 'next', 'ask'),
      edge('ask', 'done', 'mark'),
      edge('ask', 'noMatch', 'thanks'),
      edge('ask', 'timeout', 'thanks'),
      edge('mark', 'next', 'thanks'),
    ],
    settings: { fallbackNodeId: 'thanks' },
  } as unknown as FlowDocumentV1;
}

const settings: SimSettings = {
  language: 'en',
  channel: 'WEBCHAT',
  entryPointId: 'entry-1',
  customerName: 'Test customer',
  at: new Date('2026-12-14T03:00:00Z'),
  queueStatus: {},
};

test('#1372 6e a subflow step is offered on both channels and starts with nothing chosen', () => {
  assert.ok(paletteFor('CHAT').advanced.includes('SUBFLOW'));
  assert.ok(paletteFor('VOICE').advanced.includes('SUBFLOW'));
  const fresh = defaultNode('SUBFLOW', 'n1', undefined, 'CHAT');
  assert.deepEqual(fresh.config, { flowId: '', inputs: [], outputs: [] });
  assert.equal(nodeSummary(t, fresh, 'en'), 'nodeSummary.noSubflow');
  const chosen = { ...fresh, config: { flowId: VERIFY, inputs: [], outputs: [] } } as typeof fresh;
  assert.equal(
    nodeSummary(t, chosen, 'en', undefined, () => 'Verify'),
    'Verify',
  );
  assert.equal(nodeSummary(t, chosen, 'en'), 'nodeSummary.subflowMissing');
  assert.equal(portLabel(t, fresh, 'done', 'en'), 'port.subflow.done');
});

test('#1372 6e the trial runs the published subflow, shows its variables, then goes on by done', async () => {
  const linked = await simLink(mainFlow(), async (flowId) =>
    flowId === VERIFY ? verifyFlow() : null,
  );
  assert.ok(linked);
  const started = simStart(mainFlow(), settings, [], undefined, linked);
  assert.ok(started.ok);
  assert.equal(simSubflowId(started.session), VERIFY);
  assert.ok(started.session.lines.some((line) => line.kind === 'bot' && line.text === 'Hello Bob'));
  // inside the subflow only its own variables are shown, sensitive ones marked
  assert.deepEqual(
    simVariables(started.session).map((variable) => [variable.key, variable.sensitive]),
    [
      ['name', false],
      ['verified', false],
      ['code', true],
    ],
  );
  // the canvas of the main flow highlights the SUBFLOW step while the subflow runs
  assert.equal(simTrail(started.session).current, 'verify');
  const answered = simAnswer(started.session, '1234');
  assert.equal(simSubflowId(answered), null);
  assert.equal(answered.enqueue?.queueId, QUEUE);
  assert.equal(answered.run.vars.ok, true);
  assert.ok(simTrail(answered).taken.has('verify:done'));
});

test('#1372 6e a subflow that is not published keeps the trial from starting', async () => {
  const linked = await simLink(mainFlow(), async () => null);
  assert.equal(linked, null);
  const started = simStart(mainFlow(), settings, [], undefined, linked);
  assert.deepEqual(started, { ok: false, reason: 'SUBFLOW_UNAVAILABLE' });
});

test('#1372 6e the contract of a subflow follows its variables when renamed or removed', () => {
  let document = verifyFlow();
  const name = document.variables.find((item) => item.key === 'name')!;
  document = applyCommand(document, {
    type: 'UPSERT_VARIABLE',
    previousKey: 'name',
    variable: { ...name, key: 'customer' },
    contract: contractRole(document, 'name'),
  });
  assert.deepEqual(document.contract, {
    inputs: [{ key: 'customer', required: true }],
    outputs: [{ key: 'verified' }],
  });
  document = applyCommand(document, {
    type: 'UPSERT_VARIABLE',
    previousKey: 'code',
    variable: { key: 'code', type: 'string', sensitive: true },
    contract: { input: 'optional', output: true },
  });
  assert.deepEqual(document.contract, {
    inputs: [{ key: 'customer', required: true }, { key: 'code' }],
    outputs: [{ key: 'verified' }, { key: 'code' }],
  });
  document = applyCommand(document, { type: 'REMOVE_VARIABLE', key: 'verified' });
  assert.deepEqual(document.contract, {
    inputs: [{ key: 'customer', required: true }, { key: 'code' }],
    outputs: [{ key: 'code' }],
  });
});
