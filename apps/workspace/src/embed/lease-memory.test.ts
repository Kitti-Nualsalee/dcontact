import assert from 'node:assert/strict';
import test from 'node:test';
import { createLeaseMemory } from './lease-memory.js';

function storage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    api: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    } as unknown as Storage,
  };
}
const KEY = 'dphone-embed:lease:https://crm.example.test';

test('offers the lease held before a reload and keeps it until a held lease is lost', () => {
  const { data, api } = storage({ [KEY]: 'lease-1' });
  const memory = createLeaseMemory(() => api, 'https://crm.example.test');
  // the first report of "no lease" comes before the acquire and must not erase it
  memory.changed(undefined);
  assert.equal(memory.resume(), 'lease-1');
  memory.changed('lease-1');
  assert.equal(data.get(KEY), 'lease-1');
  memory.changed(undefined);
  assert.equal(memory.resume(), undefined);
  assert.equal(data.has(KEY), false);
});

test('remembers a new lease and is scoped to the host origin', () => {
  const { data, api } = storage({ 'dphone-embed:lease:https://other.example.test': 'x' });
  const memory = createLeaseMemory(() => api, 'https://crm.example.test');
  assert.equal(memory.resume(), undefined);
  memory.changed('lease-2');
  assert.equal(data.get(KEY), 'lease-2');
});

test('a page without storage still works, it just cannot resume', () => {
  const memory = createLeaseMemory(() => {
    throw new Error('blocked');
  }, 'https://crm.example.test');
  assert.equal(memory.resume(), undefined);
  assert.doesNotThrow(() => memory.changed('lease-3'));
});
