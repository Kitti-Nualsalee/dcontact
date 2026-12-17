import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RESUME_WINDOW_MS,
  readWorkingMarker,
  resumableMarker,
  stampUnload,
  writeWorkingMarker,
} from './working-marker.js';

function memory(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  } as unknown as Storage;
}

test('Ready and Not Ready are remembered for the agent; Offline and the end of work clear it', () => {
  const storage = memory();
  const store = () => storage;
  writeWorkingMarker({ choice: { state: 'AVAILABLE' }, agentId: 'a1', leaseId: 'l1' }, store);
  assert.deepEqual(readWorkingMarker(store), {
    choice: { state: 'AVAILABLE' },
    agentId: 'a1',
    leaseId: 'l1',
  });
  writeWorkingMarker({ choice: { state: 'BREAK', reasonCode: 'LUNCH' }, agentId: 'a1' }, store);
  assert.deepEqual(readWorkingMarker(store)?.choice, { state: 'BREAK', reasonCode: 'LUNCH' });
  writeWorkingMarker({ choice: { state: 'OFFLINE' }, agentId: 'a1' }, store);
  assert.equal(readWorkingMarker(store), undefined);
  writeWorkingMarker({ choice: { state: 'AVAILABLE' }, agentId: 'a1' }, store);
  writeWorkingMarker(undefined, store);
  assert.equal(readWorkingMarker(store), undefined);
});

test('only a reload of the same agent within the window resumes', () => {
  const storage = memory();
  const store = () => storage;
  writeWorkingMarker({ choice: { state: 'AVAILABLE' }, agentId: 'a1', leaseId: 'l1' }, store);
  // a duplicated tab copies the marker of a page that has not gone away: no stamp, no resume
  assert.equal(resumableMarker(readWorkingMarker(store), 'a1', 1_000), undefined);

  stampUnload(1_000, store);
  const marker = readWorkingMarker(store);
  assert.equal(resumableMarker(marker, 'a1', 1_500)?.leaseId, 'l1');
  // another sign-in in the same tab
  assert.equal(resumableMarker(marker, 'a2', 1_500), undefined);
  // a tab restored long after it was closed
  assert.equal(resumableMarker(marker, 'a1', 1_000 + RESUME_WINDOW_MS + 1), undefined);

  // working again after the resume writes a fresh marker without the stamp
  writeWorkingMarker({ choice: { state: 'AVAILABLE' }, agentId: 'a1', leaseId: 'l2' }, store);
  assert.equal(resumableMarker(readWorkingMarker(store), 'a1', 1_500), undefined);
});

test('#1329 Not Ready without a reason is a working choice', () => {
  const storage = memory();
  storage.setItem('dcontact.workspace.working', '{"agentId":"a1","choice":{"state":"BREAK"}}');
  assert.deepEqual(readWorkingMarker(() => storage)?.choice, { state: 'BREAK' });
});

test('a broken or foreign value is not taken as working', () => {
  const storage = memory();
  for (const raw of [
    '{',
    '"x"',
    '{"choice":{"state":"AVAILABLE"}}',
    '{"agentId":"a1","choice":{"state":"OFFLINE"}}',
    '{"agentId":"a1","choice":{"state":"BREAK","reasonCode":7}}',
  ]) {
    storage.setItem('dcontact.workspace.working', raw);
    assert.equal(
      readWorkingMarker(() => storage),
      undefined,
      raw,
    );
  }
  assert.equal(
    readWorkingMarker(() => {
      throw new Error('blocked');
    }),
    undefined,
  );
});

test('a reload may take back its own lease; a duplicated or old tab may not', async () => {
  const { rememberOwnLease, reclaimableLease } = await import('./working-marker.js');
  const storage = memory();
  const store = () => storage;
  rememberOwnLease('l1', store);
  assert.equal(reclaimableLease(1_000, store), undefined);
  stampUnload(1_000, store);
  assert.equal(reclaimableLease(2_000, store), 'l1');
  assert.equal(reclaimableLease(1_000 + RESUME_WINDOW_MS + 1, store), undefined);
  rememberOwnLease('l2', store);
  assert.equal(reclaimableLease(2_000, store), undefined);
  rememberOwnLease(undefined, store);
  stampUnload(3_000, store);
  assert.equal(reclaimableLease(3_500, store), undefined);
});
