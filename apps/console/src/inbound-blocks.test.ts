import assert from 'node:assert/strict';
import test from 'node:test';
import { expiryOf, filterRules, hasEnded, type BlockRule } from './inbound-blocks/api.js';

const rule = (value: string, reason: string, expiresAt: string | null = null): BlockRule => ({
  id: value,
  kind: 'NUMBER',
  value,
  effect: 'BLOCK',
  reason,
  expiresAt,
  createdAt: '2026-12-18T00:00:00.000Z',
  createdBy: null,
  hitCount: 0,
  lastHitAt: null,
});

test('#1327 search finds a number however it is typed, or a word of the reason', () => {
  const rules = [rule('+66812345678', 'Prank calls'), rule('+6690', 'Robocall range')];
  const found = (query: string) => filterRules(rules, query).map((item) => item.value);
  assert.deepEqual(found(''), ['+66812345678', '+6690']);
  assert.deepEqual(found('081-234'), ['+66812345678']);
  assert.deepEqual(found('+6681'), ['+66812345678']);
  assert.deepEqual(found('090'), ['+6690']);
  assert.deepEqual(found('robo'), ['+6690']);
  assert.deepEqual(found('8'), []);
});

test('#1327 an ended rule is told apart, and a choice of days becomes an end time', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  assert.equal(hasEnded(rule('+1', '', '2026-12-17T23:59:59Z'), now), true);
  assert.equal(hasEnded(rule('+1', '', '2026-12-18T00:00:01Z'), now), false);
  assert.equal(hasEnded(rule('+1', ''), now), false);
  assert.equal(expiryOf(null, now), null);
  assert.equal(expiryOf(7, now), '2026-12-25T00:00:00.000Z');
});
