import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalPhoneNumber,
  phoneLookupForms,
  phoneNumberHash,
} from './phone-number-authorization.js';

test('the number HMAC matches the vector Telephony checks against', () => {
  assert.equal(
    phoneNumberHash(
      'phone-number-hash-key-for-the-shared-vector',
      '00000000-0000-4000-8000-000000000001',
      '+66812345678',
    ),
    '10afd4634daff0cff916e3bc779e4229345546b4c1d185bad82aab8f4fd21a7b',
  );
});

test('canonical numbers follow Customer 360: Thai national, trunk zero and separators', () => {
  assert.equal(canonicalPhoneNumber('0812345678'), '+66812345678');
  assert.equal(canonicalPhoneNumber('+660812345678'), '+66812345678');
  assert.equal(canonicalPhoneNumber('+66812345678'), '+66812345678');
  assert.equal(canonicalPhoneNumber('0000000000'), null);
  assert.equal(canonicalPhoneNumber('1001'), null);
});

test('legacy identity forms of a Thai number', () => {
  assert.deepEqual(phoneLookupForms('+66812345678').sort(), [
    '+66812345678',
    '0812345678',
    '66812345678',
  ]);
  assert.deepEqual(phoneLookupForms('+6591234567').sort(), ['+6591234567', '6591234567']);
});
