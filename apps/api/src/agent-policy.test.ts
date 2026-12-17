import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentPolicyError, parseAgentPolicyInput } from './agent-policy.js';

test('the limit is a whole number from 1 to 10, or null for never', () => {
  const parse = (missedOfferLimit: unknown) =>
    parseAgentPolicyInput({ expectedRevision: 0, missedOfferLimit }).policy.missedOfferLimit;
  assert.deepEqual([1, 10, null].map(parse), [1, 10, null]);
  for (const bad of [0, 11, 1.5, '2', undefined, true])
    assert.throws(() => parse(bad), AgentPolicyError, String(bad));
});

test('an unknown field or a missing revision is refused and named', () => {
  for (const [body, field] of [
    [{ expectedRevision: 0, missedOfferLimit: 2, tenantId: 'x' }, 'tenantId'],
    [{ missedOfferLimit: 2 }, 'expectedRevision'],
    [null, undefined],
    [[], undefined],
  ] as const)
    assert.throws(
      () => parseAgentPolicyInput(body),
      (error: unknown) => error instanceof AgentPolicyError && error.field === field,
    );
});

test('#1329 whether a Not Ready reason is required is a yes or no, and a client that predates it sends nothing', () => {
  const parse = (body: Record<string, unknown>) =>
    parseAgentPolicyInput({ expectedRevision: 0, missedOfferLimit: null, ...body }).policy
      .notReadyReasonRequired;
  assert.equal(parse({}), undefined);
  assert.equal(parse({ notReadyReasonRequired: false }), false);
  for (const bad of ['false', 0, null])
    assert.throws(
      () => parse({ notReadyReasonRequired: bad }),
      (error: unknown) =>
        error instanceof AgentPolicyError && error.field === 'notReadyReasonRequired',
    );
});
