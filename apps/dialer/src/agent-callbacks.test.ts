import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentCallbackError,
  dialableNumber,
  noteInput,
  numberDialability,
  requestedForInput,
  versionInput,
} from './agent-callbacks.js';

const now = new Date('2026-11-28T03:00:00.000Z');
const invalid = (field: string) => (error: unknown) =>
  error instanceof AgentCallbackError && error.code === 'INVALID_INPUT' && error.field === field;

test('round one dials internal numbers only', () => {
  assert.equal(dialableNumber('1001'), '1001');
  assert.equal(dialableNumber(' 1 001 '), '1001');
  assert.equal(dialableNumber('2001'), null);
  assert.equal(dialableNumber('+66812345678'), null);
  assert.equal(dialableNumber('10011'), null);
  assert.equal(dialableNumber('081-234-5678'), null);
});

const allowThailand = { deployment: true, tenant: { allowedCountryCodes: ['66'] } };

test('external dialing adds Thai national and E.164 numbers the tenant allows (#1126, #1129)', () => {
  assert.equal(dialableNumber('1001', allowThailand), '1001');
  assert.equal(dialableNumber('081-234-5678', allowThailand), '0812345678');
  assert.equal(dialableNumber('02 123 4567', allowThailand), '021234567');
  assert.equal(dialableNumber('+66 81 234 5678', allowThailand), '+66812345678');
  assert.equal(dialableNumber('(02) 123-4567', allowThailand), '021234567');
  for (const value of [
    '2001',
    '0012345678',
    '08123',
    '+0812345678',
    '081234567890',
    '0812345678;tag',
  ])
    assert.equal(dialableNumber(value, allowThailand), null);
});

test('why a number cannot be dialled (#1129)', () => {
  // the deployment cannot dial outside numbers at all: as before
  assert.deepEqual(numberDialability('0812345678'), { reason: 'NUMBER_NOT_DIALABLE' });
  // the deployment can, the tenant has not been turned on (or has no caller ID)
  assert.deepEqual(numberDialability('0812345678', { deployment: true, tenant: null }), {
    reason: 'EXTERNAL_DIALING_DISABLED',
  });
  // an internal number never depends on outside dialing
  assert.deepEqual(numberDialability('1001', { deployment: true, tenant: null }), {
    number: '1001',
  });
  assert.deepEqual(numberDialability('+6512345678', allowThailand), {
    reason: 'NUMBER_NOT_ALLOWED',
  });
  assert.deepEqual(
    numberDialability('+88212345678', {
      deployment: true,
      tenant: { allowedCountryCodes: ['66', '882'] },
    }),
    {
      reason: 'NUMBER_NOT_ALLOWED',
    },
  );
  assert.deepEqual(
    numberDialability('+6512345678', {
      deployment: true,
      tenant: { allowedCountryCodes: ['66', '65'] },
    }),
    {
      number: '+6512345678',
    },
  );
});

test('the time is at least a minute and at most 30 days ahead, as an ISO timestamp', () => {
  assert.equal(
    requestedForInput('2026-11-28T03:01:00.000Z', now).toISOString(),
    '2026-11-28T03:01:00.000Z',
  );
  assert.equal(
    requestedForInput('2026-11-28T10:30:00+07:00', now).toISOString(),
    '2026-11-28T03:30:00.000Z',
  );
  for (const value of [
    '2026-11-28T03:00:30.000Z',
    '2026-12-28T03:00:01.000Z',
    'tomorrow',
    1,
    '2026/11/29',
  ])
    assert.throws(() => requestedForInput(value, now), invalid('requestedFor'));
});

test('a note is optional, trimmed and at most 500 characters; a version is a positive integer', () => {
  assert.equal(noteInput(undefined), null);
  assert.equal(noteInput('   '), null);
  assert.equal(noteInput('  call after lunch '), 'call after lunch');
  assert.equal(noteInput('x'.repeat(500))?.length, 500);
  assert.throws(() => noteInput('x'.repeat(501)), invalid('note'));
  assert.throws(() => noteInput(5), invalid('note'));
  assert.equal(versionInput(3), 3);
  for (const value of [0, 1.5, '2', null])
    assert.throws(() => versionInput(value), invalid('expectedVersion'));
});
