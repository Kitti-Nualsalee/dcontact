import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFlow, type CompiledFlowV1 } from './compile.js';
import { FLOW_NODE_TYPES_BY_FAMILY, type FlowDocumentV1 } from './document.js';
import {
  MASKED,
  activeFlow,
  attachedData,
  maskRun,
  startRun,
  step,
  type FlowEffect,
  type FlowRunState,
} from './engine.js';
import { SUPPORT_QUEUE } from './fixtures.js';
import { linkSubflows, linkedNodes, type SubflowLoader, type SubflowVersion } from './subflow.js';

const MAIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const VERIFY = 'aaaaaaaa-0000-4000-8000-000000000002';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000003';
const NOW = new Date('2026-12-25T03:00:00.000Z');
const env = { now: NOW };

const edge = (from: string, port: string, to: string) => ({
  edgeId: `${from}-${port}`,
  source: { nodeId: from, portId: port },
  target: { nodeId: to },
});

/** main: name := Bob → verify (name → name; verified → ok, code → code) → queue */
function mainFlow(call: Record<string, unknown> = {}, flowId = VERIFY): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    variables: [
      { key: 'name', type: 'string' },
      { key: 'ok', type: 'boolean', label: 'Verified', showToAgent: true, reportable: true },
      { key: 'code', type: 'string', sensitive: true },
    ],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [
      {
        nodeId: 'who',
        type: 'SETVAR',
        config: { assignments: [{ var: 'name', value: { value: 'Bob' } }] },
      },
      {
        nodeId: 'verify',
        type: 'SUBFLOW',
        config: {
          flowId,
          inputs: [{ key: 'name', source: { var: 'name' } }],
          outputs: [
            { key: 'verified', var: 'ok' },
            { key: 'code', var: 'code' },
          ],
          ...call,
        },
      },
      { nodeId: 'q', type: 'QUEUE', config: { queue: { value: SUPPORT_QUEUE } } },
      { nodeId: 'bye', type: 'END', config: { text: { en: 'Bye' } } },
    ],
    edges: [
      edge('start', 'next', 'who'),
      edge('who', 'next', 'verify'),
      edge('verify', 'done', 'q'),
      edge('q', 'failed', 'bye'),
    ],
    settings: { fallbackNodeId: 'bye' },
  } as unknown as FlowDocumentV1;
}

/** verify: hello {{name}} → ask code → verified := true, name := changed → thanks (returns) */
function verifyFlow(extra: Partial<Record<string, unknown>> = {}): FlowDocumentV1 {
  return {
    schemaVersion: 'FLOW_AUTHORING_V1',
    family: 'CHAT',
    kind: 'SUBFLOW',
    contract: {
      inputs: [{ key: 'name', required: true }],
      outputs: [{ key: 'verified' }, { key: 'code' }],
    },
    variables: [
      { key: 'name', type: 'string' },
      { key: 'verified', type: 'boolean', defaultValue: false },
      { key: 'code', type: 'string', sensitive: true },
      { key: 'step', type: 'string', label: 'Step', showToAgent: true },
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
        config: {
          assignments: [
            { var: 'verified', value: { value: true } },
            { var: 'name', value: { value: 'changed' } },
            { var: 'step', value: { value: 'checked' } },
          ],
        },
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
    ...extra,
  } as unknown as FlowDocumentV1;
}

function compile(doc: FlowDocumentV1): CompiledFlowV1 {
  const result = compileFlow(doc);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

function loader(flows: Record<string, CompiledFlowV1>, calls: string[] = []): SubflowLoader {
  return async (flowId, pinned) => {
    calls.push(`${flowId}@${pinned ?? 'published'}`);
    const compiled = flows[flowId];
    return compiled ? ({ versionId: pinned ?? `${flowId}-v1`, compiled } as SubflowVersion) : null;
  };
}

async function linked(): Promise<CompiledFlowV1> {
  const result = await linkSubflows(
    MAIN,
    compile(mainFlow()),
    loader({ [VERIFY]: compile(verifyFlow()) }),
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { compiled: CompiledFlowV1 }).compiled;
}

const texts = (effects: readonly FlowEffect[]) =>
  effects.filter((e) => e.type === 'message').map((e) => (e as { text: string }).text);

test('#1372 6e a SUBFLOW node and a subflow contract compile; their mistakes do not', () => {
  const main = compile(mainFlow());
  assert.deepEqual(main.references.subflowIds, [VERIFY]);
  assert.equal(main.kind, undefined);
  const verify = compile(verifyFlow());
  assert.equal(verify.kind, 'SUBFLOW');
  assert.deepEqual(verify.contract, {
    inputs: [{ key: 'name', type: 'string', required: true, sensitive: false }],
    outputs: [
      { key: 'verified', type: 'boolean', sensitive: false },
      { key: 'code', type: 'string', sensitive: true },
    ],
  });
  assert.ok(FLOW_NODE_TYPES_BY_FAMILY.VOICE.includes('SUBFLOW'));

  const codes = (doc: unknown) => compileFlow(doc).diagnostics.map((d) => d.code);
  assert.ok(
    codes({ ...mainFlow(), contract: { inputs: [], outputs: [] } }).includes('DOCUMENT_INVALID'),
  );
  assert.ok(codes(verifyFlow({ contract: undefined })).includes('DOCUMENT_INVALID'));
  assert.ok(
    codes(verifyFlow({ contract: { inputs: [{ key: 'nope' }], outputs: [] } })).includes(
      'VARIABLE_UNDECLARED',
    ),
  );
  assert.ok(
    codes(
      verifyFlow({ contract: { inputs: [{ key: 'name' }, { key: 'name' }], outputs: [] } }),
    ).includes('KEY_DUPLICATE'),
  );
  assert.ok(codes(mainFlow({ flowId: 'not-a-uuid' })).includes('CONFIG_INVALID'));
  assert.ok(
    codes(mainFlow({ outputs: [{ key: 'verified', var: 'missing' }] })).includes(
      'VARIABLE_UNDECLARED',
    ),
  );
  assert.ok(
    codes(mainFlow({ inputs: [{ key: 'name', source: { var: 'missing' } }] })).includes(
      'VARIABLE_UNDECLARED',
    ),
  );
  assert.ok(
    codes(
      mainFlow({
        outputs: [
          { key: 'verified', var: 'ok' },
          { key: 'code', var: 'ok' },
        ],
      }),
    ).includes('KEY_DUPLICATE'),
  );
});

test('#1372 6e linking checks family, kind, recursion, depth and the contract', async () => {
  const main = compile(mainFlow());
  const verify = compile(verifyFlow());
  const link = (flows: Record<string, CompiledFlowV1>, root = main, rootId = MAIN) =>
    linkSubflows(rootId, root, loader(flows));
  const failed = async (result: ReturnType<typeof link>, error: string) => {
    const value = await result;
    assert.equal(value.ok, false, JSON.stringify(value));
    assert.equal((value as { error: string }).error, error);
    return value as { nodeId: string; flowId: string; detail?: string };
  };

  const ok = await link({ [VERIFY]: verify });
  assert.equal(ok.ok, true);
  assert.deepEqual((ok as { pins: object }).pins, { [VERIFY]: `${VERIFY}-v1` });

  const missing = await failed(link({}), 'SUBFLOW_UNAVAILABLE');
  assert.equal(missing.nodeId, 'verify');
  assert.equal(missing.flowId, VERIFY);
  await failed(
    link({ [VERIFY]: compile({ ...verifyFlow(), kind: 'FLOW', contract: undefined } as never) }),
    'SUBFLOW_NOT_CALLABLE',
  );
  const voiceVerify = compile({
    ...verifyFlow(),
    family: 'VOICE',
    nodes: [{ nodeId: 'thanks', type: 'END', config: {} }],
    edges: [edge('start', 'next', 'thanks')],
    contract: {
      inputs: [{ key: 'name', required: true }],
      outputs: [{ key: 'verified' }, { key: 'code' }],
    },
  } as never);
  await failed(link({ [VERIFY]: voiceVerify }), 'SUBFLOW_NOT_CALLABLE');

  // the subflow calls the flow that called it
  const loop = compile(
    verifyFlow({
      nodes: [
        ...verifyFlow().nodes.slice(0, 3),
        {
          nodeId: 'again',
          type: 'SUBFLOW',
          config: { flowId: MAIN.toUpperCase() },
        },
        { nodeId: 'thanks', type: 'END', config: {} },
      ],
      edges: [
        edge('start', 'next', 'hello'),
        edge('hello', 'next', 'ask'),
        edge('ask', 'done', 'mark'),
        edge('ask', 'noMatch', 'thanks'),
        edge('ask', 'timeout', 'thanks'),
        edge('mark', 'next', 'again'),
        edge('again', 'done', 'thanks'),
      ],
    }),
  );
  const recursion = await failed(link({ [VERIFY]: loop, [MAIN]: main }), 'SUBFLOW_RECURSION');
  assert.equal(recursion.nodeId, 'verify', 'reported at the node of the flow given');
  assert.equal(recursion.flowId, MAIN);

  // a chain of subflows, each calling the next: three levels below the main flow is the most
  const chain = (ids: readonly string[]) => {
    const flows: Record<string, CompiledFlowV1> = {};
    ids.forEach((id, i) => {
      const nextId = ids[i + 1];
      flows[id] = compile({
        schemaVersion: 'FLOW_AUTHORING_V1',
        family: 'CHAT',
        kind: 'SUBFLOW',
        contract: { inputs: [], outputs: [] },
        variables: [],
        trigger: { nodeId: 'start', type: 'TRIGGER' },
        nodes: [
          ...(nextId ? [{ nodeId: 'call', type: 'SUBFLOW', config: { flowId: nextId } }] : []),
          { nodeId: 'end', type: 'END', config: {} },
        ],
        edges: nextId
          ? [edge('start', 'next', 'call'), edge('call', 'done', 'end')]
          : [edge('start', 'next', 'end')],
        settings: { fallbackNodeId: 'end' },
      } as never);
    });
    return flows;
  };
  const level = (n: number) => `cccccccc-0000-4000-8000-00000000000${n}`;
  const root = compile(mainFlow({ flowId: level(1), inputs: [], outputs: [] }));
  assert.equal((await link(chain([level(1), level(2), level(3)]), root)).ok, true);
  await failed(link(chain([level(1), level(2), level(3), level(4)]), root), 'SUBFLOW_TOO_DEEP');

  // the contract
  const contract = (call: Record<string, unknown>) =>
    failed(link({ [VERIFY]: verify }, compile(mainFlow(call))), 'SUBFLOW_CONTRACT');
  assert.match((await contract({ inputs: [] })).detail ?? '', /name is required/);
  await contract({
    inputs: [
      { key: 'name', source: { value: 'x' } },
      { key: 'nope', source: { value: 1 } },
    ],
  });
  await contract({ inputs: [{ key: 'name', source: { value: 1 } }] });
  await contract({ inputs: [{ key: 'name', source: { var: 'ok' } }] });
  await contract({ outputs: [{ key: 'verified', var: 'name' }] });
  // a sensitive output only into a sensitive variable, a sensitive input only into a sensitive slot
  await contract({ outputs: [{ key: 'code', var: 'name' }] });
  await contract({ inputs: [{ key: 'name', source: { var: 'code' } }] });
});

test('#1372 6e a run keeps the subflow versions it started with', async () => {
  const calls: string[] = [];
  const flows = { [VERIFY]: compile(verifyFlow()) };
  const first = await linkSubflows(MAIN, compile(mainFlow()), loader(flows, calls));
  assert.equal(first.ok, true);
  const run = startRun(
    (first as { compiled: CompiledFlowV1 }).compiled,
    { language: 'en', system: {} },
    env,
  );
  assert.deepEqual(run.run.pins, { [VERIFY]: `${VERIFY}-v1` });
  const again = await linkSubflows(MAIN, compile(mainFlow()), loader(flows, calls), {
    [VERIFY]: 'pinned-v7',
  });
  assert.equal(again.ok, true);
  assert.deepEqual(calls, [`${VERIFY}@published`, `${VERIFY}@pinned-v7`]);
  // what hosts load for a run covers the subflows too
  const nodes = [...linkedNodes((again as { compiled: CompiledFlowV1 }).compiled)];
  assert.ok(nodes.some((node) => node.nodeId === 'ask'));
});

test('#1372 6e a subflow runs with its own variables and gives back only its outputs', async () => {
  const compiled = await linked();
  const started = startRun(compiled, { language: 'en', system: {} }, env);
  assert.deepEqual(texts(started.effects), ['Hello Bob', 'Your code?']);
  assert.equal(started.run.frames?.length, 1);
  assert.equal(started.run.wait?.nodeId, 'ask');
  assert.equal(activeFlow(compiled, started.run)?.kind, 'SUBFLOW');
  // inside the subflow the run sees only the subflow's variables
  assert.deepEqual(Object.keys(started.run.vars).sort(), ['code', 'name', 'step', 'verified']);

  const answered = step(compiled, started.run, { type: 'input', inputId: 'm1', text: '4321' }, env);
  assert.deepEqual(texts(answered.effects), ['Thanks']);
  assert.ok(
    !answered.effects.some((effect) => effect.type === 'close'),
    'the subflow END does not close',
  );
  const run = answered.run;
  assert.equal(run.status, 'WAITING');
  assert.equal(run.wait?.kind, 'ENQUEUE');
  assert.deepEqual(run.frames, []);
  assert.deepEqual(run.vars, { name: 'Bob', ok: true, code: '4321' });

  const enqueue = answered.effects.find((effect) => effect.type === 'enqueue') as Extract<
    FlowEffect,
    { type: 'enqueue' }
  >;
  assert.deepEqual(enqueue.attached.variables, [{ key: 'ok', label: 'Verified', value: true }]);
  assert.deepEqual(enqueue.attached.reportable, { ok: true });

  const inside = run.trace.filter((entry) => entry.flowId === VERIFY).map((entry) => entry.nodeId);
  assert.deepEqual(inside, ['hello', 'ask', 'ask', 'mark', 'thanks']);
  const masked = run.trace.find((entry) => entry.nodeId === 'ask' && entry.port === 'done');
  assert.equal(masked?.value, MASKED);
});

test('#1372 6e the Agent sees the subflow values of a queue inside it; ended runs are masked in every scope', async () => {
  const compiled = await linked();
  const started = startRun(compiled, { language: 'en', system: {} }, env);
  const inside: FlowRunState = {
    ...started.run,
    vars: { ...started.run.vars, step: 'asking', code: '9999' },
  };
  const attached = attachedData(compiled, inside);
  assert.deepEqual(attached.variables, [{ key: 'step', label: 'Step', value: 'asking' }]);
  assert.deepEqual(attached.reportable, { ok: null });

  const outer = {
    ...inside,
    frames: [{ ...inside.frames![0]!, vars: { name: 'Bob', ok: null, code: '1111' } }],
  };
  const masked = maskRun(compiled, outer);
  assert.equal(masked.vars.code, MASKED);
  assert.equal(masked.frames?.[0]?.vars.code, MASKED);
  assert.equal(masked.vars.step, 'asking');
});

test('#1372 6e a run inside a subflow the flow was not linked with keeps none of its values', async () => {
  const compiled = await linked();
  const started = startRun(compiled, { language: 'en', system: {} }, env);
  const inside = { ...started.run, vars: { ...started.run.vars, code: '9999' } };
  const masked = maskRun(compile(mainFlow()), inside);
  assert.deepEqual(masked.vars, {});
  assert.deepEqual(masked.frames, []);
});

test('#1372 6e a run whose subflow is not linked fails to the entry queue; an unlinked node goes to the fallback', async () => {
  const compiled = await linked();
  const started = startRun(compiled, { language: 'en', system: {} }, env);
  const lost = step(
    compile(mainFlow()),
    started.run,
    { type: 'input', inputId: 'm1', text: '1' },
    env,
  );
  assert.equal(lost.run.status, 'FAILED');
  assert.deepEqual(lost.run.outcome, {
    kind: 'FAILED',
    nodeId: 'ask',
    reason: 'SUBFLOW_UNAVAILABLE',
  });

  const unlinked = startRun(compile(mainFlow()), { language: 'en', system: {} }, env);
  assert.deepEqual(texts(unlinked.effects), ['Bye']);
  assert.ok(unlinked.run.trace.some((entry) => entry.note === 'failed:SUBFLOW_UNAVAILABLE'));
  assert.equal(unlinked.run.outcome?.kind, 'ENDED');
  // a run that started unlinked records that it started with no subflow, so it never takes one later
  assert.deepEqual(unlinked.run.pins, {});
});

test('#1372 6e a queue inside a subflow hands the work over from there', async () => {
  const queued = compile(
    verifyFlow({
      nodes: [
        ...verifyFlow().nodes.slice(0, 2),
        { nodeId: 'mark', type: 'QUEUE', config: { queue: { value: SUPPORT_QUEUE } } },
        { nodeId: 'thanks', type: 'END', config: {} },
      ],
      edges: [
        edge('start', 'next', 'hello'),
        edge('hello', 'next', 'ask'),
        edge('ask', 'done', 'mark'),
        edge('ask', 'noMatch', 'thanks'),
        edge('ask', 'timeout', 'thanks'),
        edge('mark', 'failed', 'thanks'),
      ],
    }),
  );
  const result = await linkSubflows(MAIN, compile(mainFlow()), loader({ [VERIFY]: queued }));
  const compiled = (result as { compiled: CompiledFlowV1 }).compiled;
  const started = startRun(compiled, { language: 'en', system: {} }, env);
  const answered = step(compiled, started.run, { type: 'input', inputId: 'm1', text: '1' }, env);
  const enqueue = answered.effects.find((effect) => effect.type === 'enqueue') as Extract<
    FlowEffect,
    { type: 'enqueue' }
  >;
  assert.equal(answered.run.wait?.nodeId, 'mark');
  const taken = step(
    compiled,
    answered.run,
    { type: 'enqueue.result', token: enqueue.token, ok: true, queueId: SUPPORT_QUEUE },
    env,
  );
  assert.equal(taken.run.status, 'HANDED_OFF');
  assert.deepEqual(taken.run.outcome, { kind: 'QUEUED', nodeId: 'mark', queueId: SUPPORT_QUEUE });
  assert.equal(OTHER.length, 36);
});
