import assert from 'node:assert/strict';
import test from 'node:test';
import { readOwnerIdentity, rememberOwnerIdentity } from './owner-identity.js';

const config = { tenant: 'demo', allowedHostOrigins: ['https://crm.example.test'] };

function memory(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test('a stored identity for an allowed origin lets a reloaded owner window start', () => {
  const storage = memory();
  rememberOwnerIdentity(() => storage, { tenant: 'demo', hostOrigin: 'https://crm.example.test' });
  assert.deepEqual(
    readOwnerIdentity(() => storage, config),
    { tenant: 'demo', hostOrigin: 'https://crm.example.test' },
  );
});

test('nothing stored means a directly opened owner URL stays blank', () => {
  assert.equal(
    readOwnerIdentity(() => memory(), config),
    null,
  );
});

test('an origin the server no longer allows is not trusted', () => {
  const storage = memory();
  rememberOwnerIdentity(() => storage, { tenant: 'demo', hostOrigin: 'https://old.example.test' });
  assert.equal(
    readOwnerIdentity(() => storage, config),
    null,
  );
});

test('another tenant or malformed data is ignored', () => {
  const other = memory();
  rememberOwnerIdentity(() => other, { tenant: 'other', hostOrigin: 'https://crm.example.test' });
  assert.equal(
    readOwnerIdentity(() => other, config),
    null,
  );
  for (const bad of ['not json', '[]', '{"tenant":1,"hostOrigin":2}', 'null'])
    assert.equal(
      readOwnerIdentity(() => memory({ 'dphone-embed:owner': bad }), config),
      null,
    );
});

test('a throwing storage is treated as nothing stored', () => {
  const broken = {
    getItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(
    readOwnerIdentity(() => broken, config),
    null,
  );
});
