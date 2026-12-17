import assert from 'node:assert/strict';
import test from 'node:test';
import { InboundBlocksError, parseInboundBlockInput } from './inbound-blocks.js';

const now = new Date('2026-12-18T00:00:00Z');
const parse = (change: Record<string, unknown>) =>
  parseInboundBlockInput(
    { kind: 'NUMBER', value: '0812345678', effect: 'BLOCK', reason: 'Spam', ...change },
    now,
  );
const refused = (change: Record<string, unknown>, code: string, field?: string) =>
  assert.throws(
    () => parse(change),
    (error) => error instanceof InboundBlocksError && error.code === code && error.field === field,
    JSON.stringify(change),
  );

test('#1327 a number is kept in E.164 however it is written', () => {
  for (const value of ['0812345678', '081-234-5678', '+66 81 234 5678', '66812345678'])
    assert.equal(parse({ value }).value, '+66812345678');
  for (const [value, kept] of [
    ['090', '+6690'],
    ['02', '+662'],
    ['+855', '+855'],
  ] as const)
    assert.equal(parse({ kind: 'PREFIX', value }).value, kept);
  assert.deepEqual(parse({ reason: ' Spam ', expiresAt: '2026-12-19T00:00:00Z' }), {
    kind: 'NUMBER',
    value: '+66812345678',
    effect: 'BLOCK',
    reason: 'Spam',
    expiresAt: new Date('2026-12-19T00:00:00Z'),
  });
});

test('#1327 a rule that cannot work or would refuse everybody is not accepted', () => {
  for (const value of ['', '1201', 'abc', '+66', 5])
    refused({ value }, 'VALIDATION_FAILED', 'value');
  for (const value of ['+66', '+6', '+1']) refused({ kind: 'PREFIX', value }, 'TOO_BROAD', 'value');
  refused({ kind: 'PREFIX', value: '0' }, 'VALIDATION_FAILED', 'value');
  refused({ kind: 'IP' }, 'VALIDATION_FAILED', 'kind');
  refused({ effect: 'DROP' }, 'VALIDATION_FAILED', 'effect');
  refused({ reason: '  ' }, 'VALIDATION_FAILED', 'reason');
  refused({ reason: 'x'.repeat(201) }, 'VALIDATION_FAILED', 'reason');
  refused({ expiresAt: '2026-12-17T00:00:00Z' }, 'VALIDATION_FAILED', 'expiresAt');
  refused({ expiresAt: 'soon' }, 'VALIDATION_FAILED', 'expiresAt');
  refused({ hitCount: 1 }, 'VALIDATION_FAILED', 'hitCount');
});
