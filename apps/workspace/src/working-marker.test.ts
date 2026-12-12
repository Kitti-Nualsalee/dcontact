import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWorkingMarker, writeWorkingMarker } from './working-marker.js';

function memory(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  } as unknown as Storage;
}

test('Ready and Not Ready are remembered; Offline and the end of work clear it', () => {
  const storage = memory();
  writeWorkingMarker({ state: 'AVAILABLE' }, 'lease-1', () => storage);
  assert.deepEqual(
    readWorkingMarker(() => storage),
    {
      choice: { state: 'AVAILABLE' },
      leaseId: 'lease-1',
    },
  );
  writeWorkingMarker({ state: 'BREAK', reasonCode: 'LUNCH' }, undefined, () => storage);
  assert.deepEqual(
    readWorkingMarker(() => storage),
    {
      choice: { state: 'BREAK', reasonCode: 'LUNCH' },
    },
  );
  writeWorkingMarker({ state: 'OFFLINE' }, 'lease-1', () => storage);
  assert.equal(
    readWorkingMarker(() => storage),
    undefined,
  );
  writeWorkingMarker({ state: 'AVAILABLE' }, 'lease-1', () => storage);
  writeWorkingMarker(undefined, undefined, () => storage);
  assert.equal(
    readWorkingMarker(() => storage),
    undefined,
  );
});

test('a broken or foreign value is not taken as working', () => {
  const storage = memory();
  for (const raw of [
    '{',
    '"x"',
    '{"choice":{"state":"OFFLINE"}}',
    '{"choice":{"state":"BREAK"}}',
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
