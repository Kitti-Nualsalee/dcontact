import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlowDocumentV1 } from '@d-contact/flow-engine';
import { sampleDocument } from './flows/e2e-flows-api.js';
import {
  canAnswer,
  queueStatusQueues,
  simAnswer,
  simQueueAnswer,
  simStart,
  simTimeout,
  simTrail,
  simVariables,
  type SimSettings,
} from './flows/simulator.js';

const HOURS = '33333333-3333-4333-8333-333333333333';
const BILLING = '22222222-2222-4222-8222-222222222222';
const schedules = [
  {
    id: HOURS,
    timezone: 'Asia/Bangkok',
    weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' })),
  },
];
// the harness sample leaves one exit open on purpose; connect it so the flow compiles
const flow: FlowDocumentV1 = {
  ...sampleDocument,
  edges: [
    ...sampleDocument.edges,
    { edgeId: 'e10', source: { nodeId: 'toGeneral', portId: 'failed' }, target: { nodeId: 'end' } },
  ],
};
const settings = (at: string): SimSettings => ({
  language: 'en',
  channel: 'WEBCHAT',
  entryPointId: 'entry-1',
  customerName: 'Test customer',
  at: new Date(at),
  queueStatus: {},
});
// Monday 10:00 and Saturday 10:00 in Bangkok
const OPEN = '2026-12-14T03:00:00Z';
const CLOSED = '2026-12-19T03:00:00Z';

test('#1201 2b: in office hours the flow greets, asks and queues on the chosen option', () => {
  const started = simStart(flow, settings(OPEN), schedules, 'hi');
  assert.ok(started.ok);
  let session = started.session;
  assert.deepEqual(
    session.lines.map((line) => line.kind),
    ['customer', 'bot', 'bot'],
  );
  const menu = session.lines[2];
  assert.ok(menu?.kind === 'bot');
  assert.deepEqual(
    menu.quickReplies.map((reply) => reply.optionId),
    ['billing', 'other'],
  );
  assert.ok(canAnswer(session));
  session = simAnswer(session, 'Billing', 'billing');
  assert.equal(session.enqueue?.queueId, BILLING);
  session = simQueueAnswer(session, 'primary');
  assert.equal(session.run.outcome?.kind, 'QUEUED');
  assert.equal(session.lines.at(-1)?.kind, 'queued');
  const trail = simTrail(session);
  assert.ok(trail.taken.has('hours:open'));
  assert.ok(trail.taken.has('menu:billing'));
  assert.equal(simVariables(session).find((v) => v.key === 'topic')?.value, 'billing');
});

test('#1201 2b: out of hours the flow takes the closed branch and ends', () => {
  const started = simStart(flow, settings(CLOSED), schedules);
  assert.ok(started.ok);
  const session = started.session;
  assert.equal(session.run.outcome?.kind, 'ENDED');
  assert.equal(session.lines.at(-1)?.kind, 'closed');
  assert.ok(simTrail(session).taken.has('hours:closed'));
  // the path starts at the trigger, and a finished test waits nowhere
  assert.ok(simTrail(session).taken.has('start:next'));
  assert.equal(simTrail(session).current, null);
});

test('#1201 2b: a queue that refuses the work follows the failed exit; silence times out', () => {
  const started = simStart(flow, settings(OPEN), schedules);
  assert.ok(started.ok);
  let refused = simAnswer(started.session, 'Billing', 'billing');
  refused = simQueueAnswer(refused, 'failed');
  assert.ok(simTrail(refused).taken.has('toBilling:failed'));
  assert.equal(refused.run.outcome?.kind, 'ENDED');

  const silent = simTimeout(started.session);
  assert.ok(silent.lines.some((line) => line.kind === 'timeout'));
  assert.ok(silent.clock > started.session.clock);
});

test('#1201 2b: a flow with errors or an unknown schedule does not start', () => {
  assert.deepEqual(simStart(sampleDocument, settings(OPEN), schedules), {
    ok: false,
    reason: 'NOT_COMPILABLE',
  });
  assert.deepEqual(simStart(flow, settings(OPEN), []), { ok: false, reason: 'SCHEDULE_MISSING' });
  assert.deepEqual(queueStatusQueues(flow), []);
});
