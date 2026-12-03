import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAllowableCountryCode,
  isOutboundCallerId,
  outboundNumberDecision,
} from './outbound-voice';

test('a Thai national number is country 66', () => {
  assert.equal(outboundNumberDecision('0812345678', ['66']), 'ALLOWED');
  assert.equal(outboundNumberDecision('021234567', ['66']), 'ALLOWED');
  assert.equal(outboundNumberDecision('0812345678', ['1']), 'COUNTRY_NOT_ALLOWED');
});

test('E.164 needs an allowed country code', () => {
  assert.equal(outboundNumberDecision('+66812345678', ['66']), 'ALLOWED');
  assert.equal(outboundNumberDecision('+6512345678', ['66']), 'COUNTRY_NOT_ALLOWED');
  assert.equal(outboundNumberDecision('+6512345678', ['66', '65']), 'ALLOWED');
  assert.equal(outboundNumberDecision('+14155550123', ['1']), 'ALLOWED');
});

test('international networks and premium ranges are blocked whatever the tenant allows', () => {
  for (const number of [
    '+88212345678',
    '+8811234567',
    '+87012345678',
    '+97912345678',
    '+80012345678',
  ])
    assert.equal(outboundNumberDecision(number, ['66', '1', '8', '88', '882']), 'BLOCKED_NETWORK');
});

test('allowing country code 1 never opens North American premium rate', () => {
  assert.equal(outboundNumberDecision('+19005550123', ['1']), 'BLOCKED_NETWORK');
  assert.equal(outboundNumberDecision('+19765550123', ['1']), 'BLOCKED_NETWORK');
  assert.equal(outboundNumberDecision('+14155550123', ['1']), 'ALLOWED');
});

test('malformed and internal numbers are not outside numbers', () => {
  for (const number of ['1001', '0012345678', '+0812345678', '08123', '0812345678;x', ''])
    assert.equal(outboundNumberDecision(number, ['66']), 'INVALID');
});

test('country codes an operator may allow', () => {
  for (const code of ['66', '1', '65', '852', '7', '998'])
    assert.equal(isAllowableCountryCode(code), true);
  // a typo of 66 must not open a whole zone, and non-geographic ranges are never a country
  for (const code of [
    '',
    '0',
    '066',
    '1234',
    'x',
    '6',
    '2',
    '21',
    '8',
    '88',
    '882',
    '979',
    '80',
    '800',
  ])
    assert.equal(isAllowableCountryCode(code), false);
});

test('a caller ID is an outside number, never an internal one', () => {
  assert.equal(isOutboundCallerId('021000011'), true);
  assert.equal(isOutboundCallerId('+6621000011'), true);
  assert.equal(isOutboundCallerId('1234'), false);
  assert.equal(isOutboundCallerId('021000011,x'), false);
});
