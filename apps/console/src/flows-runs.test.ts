import assert from 'node:assert/strict';
import test from 'node:test';
import { sampleDocument } from './flows/e2e-flows-api.js';
import { sampleRuns, summarizeRuns } from './flows/e2e-flows-runs.js';
import { traceTrail } from './flows/simulator.js';

const runs = sampleRuns({
  flowId: 'f',
  versionId: 'v1',
  version: 1,
  entryId: 'w',
  newest: Date.parse('2026-12-13T10:00:00Z'),
});

test('a real run draws its path from the trigger through every exit it took', () => {
  const queued = runs.find((run) => run.outcome === 'QUEUED' && run.nodeId === 'toBilling')!;
  const trail = traceTrail(sampleDocument, queued.trace, null);
  assert.deepEqual([...trail.visited].sort(), ['greet', 'hours', 'menu', 'start', 'toBilling']);
  assert.ok(trail.taken.has('start:next'));
  assert.ok(trail.taken.has('menu:billing'));
  assert.equal(trail.current, null);
  const left = runs.find((run) => run.outcome === 'ABANDONED')!;
  // the "customer left" event is not a step the run passed
  assert.ok(!traceTrail(sampleDocument, left.trace, null).taken.has('menu:abandoned'));
});

test('the summary counts a step once per run and every exit it took', () => {
  const summary = summarizeRuns(runs, { days: 7, since: '', versionId: null });
  assert.equal(summary.total, 32);
  assert.equal(
    summary.inProgress + Object.values(summary.outcomes).reduce((sum, count) => sum + count, 0),
    32,
  );
  assert.equal(summary.inProgress, 1);
  const greet = summary.steps.find((step) => step.nodeId === 'greet')!;
  assert.equal(greet.runs, 32);
  assert.equal(greet.ports.next, 32);
  const menu = summary.steps.find((step) => step.nodeId === 'menu')!;
  assert.ok(menu.runs < 32, 'out of hours skips the menu');
  assert.deepEqual(summary.stoppedAt.map((row) => row.outcome).sort(), ['ABANDONED', 'FAILED']);
});
