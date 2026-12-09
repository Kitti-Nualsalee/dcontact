import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePhoneNumberPolicy, type PhoneNumberFacts } from './phone-number-policy.js';

const base: PhoneNumberFacts = {
  policyVersion: 3,
  numberDecision: 'ALLOWED',
  resolvedContacts: 0,
  restrictions: [],
};

test('a number that resolves to nobody is allowed and says so in the trace', () => {
  const result = evaluatePhoneNumberPolicy(base);
  assert.equal(result.decision, 'ALLOW');
  assert.equal(result.reasonCode, 'PHONE_ALLOWED');
  assert.equal(result.policyVersion, 3);
  assert.deepEqual(
    result.trace.find((entry) => entry.gate === 'IDENTITY'),
    { gate: 'IDENTITY', outcome: 'PASS', reasonCode: 'NUMBER_NOT_RESOLVED' },
  );
});

test('a customer number without a hard restriction is allowed', () => {
  const result = evaluatePhoneNumberPolicy({ ...base, resolvedContacts: 2 });
  assert.equal(result.decision, 'ALLOW');
  assert.deepEqual(result.trace[1], { gate: 'IDENTITY', outcome: 'PASS' });
});

for (const type of ['DNC', 'OBJECTION', 'REGULATORY']) {
  test(`${type} on a resolved contact blocks with its reason code`, () => {
    const result = evaluatePhoneNumberPolicy({
      ...base,
      resolvedContacts: 1,
      restrictions: [{ type, reasonCode: `${type}_REASON` }],
    });
    assert.equal(result.decision, 'BLOCK');
    assert.equal(result.reasonCode, `${type}_REASON`);
    assert.deepEqual(result.trace.at(-1), {
      gate: 'HARD_RESTRICTION',
      outcome: 'BLOCK',
      reasonCode: `${type}_REASON`,
    });
  });
}

test('consent revoked and inbound safety are customer-work gates and do not stop Phone', () => {
  const result = evaluatePhoneNumberPolicy({
    ...base,
    resolvedContacts: 1,
    restrictions: [
      { type: 'CONSENT_REVOKED', reasonCode: 'CONSENT_REVOKED' },
      { type: 'INBOUND_SAFETY', reasonCode: 'INBOUND_SAFETY' },
    ],
  });
  assert.equal(result.decision, 'ALLOW');
});

test('many restrictions give the same reason whatever the order', () => {
  const restrictions = [
    { type: 'OBJECTION', reasonCode: 'OBJECTION_RAISED' },
    { type: 'DNC', reasonCode: 'DNC_GLOBAL' },
  ];
  const first = evaluatePhoneNumberPolicy({ ...base, resolvedContacts: 2, restrictions });
  const second = evaluatePhoneNumberPolicy({
    ...base,
    resolvedContacts: 2,
    restrictions: [...restrictions].reverse(),
  });
  assert.equal(first.reasonCode, 'DNC_GLOBAL');
  assert.equal(second.reasonCode, 'DNC_GLOBAL');
});

for (const [decision, reason] of [
  ['INVALID', 'INVALID_NUMBER'],
  ['COUNTRY_NOT_ALLOWED', 'COUNTRY_NOT_ALLOWED'],
  ['BLOCKED_NETWORK', 'BLOCKED_NETWORK'],
] as const) {
  test(`a number the tenant may not dial (${decision}) blocks before any lookup result is used`, () => {
    const result = evaluatePhoneNumberPolicy({ ...base, numberDecision: decision });
    assert.equal(result.decision, 'BLOCK');
    assert.equal(result.reasonCode, reason);
    assert.equal(result.trace.length, 1);
  });
}
