import assert from 'node:assert/strict';
import test from 'node:test';
import { REDACT_KINDS, redactText, redactValues } from './flow-automation-redact.js';

const ALL = [...REDACT_KINDS];

test('removes phone numbers, emails, national ids and card numbers', () => {
  assert.equal(
    redactText(
      'call 081-234-5678 or +66 81 234 5678, mail a.b@example.co.th, id 1-1017-00230-71-9, card 4111 1111 1111 1111',
      ALL,
    ),
    'call [PHONE] or [PHONE], mail [EMAIL], id [NATIONAL_ID], card [CARD]',
  );
});

test('leaves amounts, order numbers and short codes alone', () => {
  const text = 'order A1234567, paid 1,250 baht, code 4821, ref 1234567890123456';
  assert.equal(redactText(text, ALL), text);
});

test('only the kinds asked for are removed', () => {
  assert.equal(redactText('081-234-5678 a@b.co', ['EMAIL']), '081-234-5678 [EMAIL]');
  assert.equal(redactText('081-234-5678', []), '081-234-5678');
});

test('values: strings are redacted, other types pass', () => {
  assert.deepEqual(redactValues({ a: 'x a@b.co', b: 5, c: null, d: true }, ALL), {
    a: 'x [EMAIL]',
    b: 5,
    c: null,
    d: true,
  });
});

test('catches Thai digits, dots and numbers spaced digit by digit', () => {
  for (const text of [
    '๐๘๑๒๓๔๕๖๗๘', // allow-thai: Thai digits on purpose
    '081.234.5678',
    '0 8 1 2 3 4 5 6 7 8',
    '(02) 123 4567',
  ])
    assert.equal(redactText(`call ${text} now`, ['PHONE']), 'call [PHONE] now', text);
  assert.equal(redactText('id 1.2345.67890.12.3', ['NATIONAL_ID']), 'id [NATIONAL_ID]');
});

test('two numbers written one after the other are both masked, not one across both', () => {
  assert.equal(
    redactText('call 081 234 5678 081 234 5679 today', ALL),
    'call [PHONE] [PHONE] today',
  );
  assert.equal(redactText('081-234-5678 02-123-4567', ['PHONE']), '[PHONE] [PHONE]');
  assert.equal(redactText('id 1101700230719 tel 0812345678', ALL), 'id [NATIONAL_ID] tel [PHONE]');
  assert.equal(redactText('ref 1234 0812345678', ['PHONE']), 'ref [PHONE]');
});

test('Thai digits outside a masked number stay as the customer wrote them', () => {
  assert.equal(
    redactText('ราคา ๑๒๕๐ บาท โทร ๐๘๑๒๓๔๕๖๗๘', ALL), // allow-thai: Thai digits on purpose
    'ราคา ๑๒๕๐ บาท โทร [PHONE]', // allow-thai: Thai digits on purpose
  );
});
