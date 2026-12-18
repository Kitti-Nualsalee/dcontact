import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCrmUrlTemplate, lacksCrmIdentifier, renderCrmUrl } from './crm-url';

const reason = (template: string) => {
  const result = checkCrmUrlTemplate(template);
  return result.ok ? 'OK' : result.reason;
};

test('a valid https template reports its origin and variables', () => {
  const result = checkCrmUrlTemplate('https://crm.example.com/c?phone={phone}&i={interactionId}');
  assert.deepEqual(result, {
    ok: true,
    origin: 'https://crm.example.com',
    variables: ['phone', 'interactionId'],
  });
});

test('the template is refused unless it is an https URL without credentials and with known variables', () => {
  assert.equal(reason('http://crm.example.com/{phone}'), 'NOT_HTTPS');
  assert.equal(reason('javascript:alert({phone})'), 'NOT_HTTPS');
  assert.equal(reason('crm.example.com/{phone}'), 'NOT_URL');
  assert.equal(reason('https://user:pw@crm.example.com/{phone}'), 'HAS_CREDENTIALS');
  assert.equal(reason('https://user@crm.example.com/{phone}'), 'HAS_CREDENTIALS');
  assert.equal(reason('https://crm.example.com/{name}'), 'UNKNOWN_VARIABLE');
  assert.equal(reason('https://crm.example.com/{phone'), 'UNBALANCED_BRACES');
  assert.equal(reason('https://crm.example.com/}{phone}'), 'UNBALANCED_BRACES');
  assert.equal(reason('https://{queue}.example.com/x'), 'VARIABLE_IN_HOST');
  assert.equal(reason('https://crm.example.com{phone}'), 'VARIABLE_IN_HOST');
  assert.equal(reason('https://crm.example.com/a b'), 'CONTROL_CHARACTERS');
  assert.equal(reason(`https://crm.example.com/${'a'.repeat(1100)}`), 'TOO_LONG');
  assert.equal(reason('https://'), 'NOT_URL');
  assert.equal(reason('https://crm.example.com/x?p={phone}#{contactId}'), 'OK');
});

test('every value is URL-encoded and can not leave the origin', () => {
  const template = 'https://crm.example.com/c/{phone}?q={queue}';
  assert.equal(
    renderCrmUrl(template, { phone: '+66 81/2?3', queue: 'a&b=c#d' }),
    'https://crm.example.com/c/%2B66%2081%2F2%3F3?q=a%26b%3Dc%23d',
  );
  const evil = renderCrmUrl('https://crm.example.com/{queue}', { queue: '@evil.com\\..//' });
  assert.equal(new URL(evil).origin, 'https://crm.example.com');
  assert.equal(renderCrmUrl(template, {}), 'https://crm.example.com/c/?q=');
  // a dot segment as a value would climb out of its place in the path
  assert.equal(
    renderCrmUrl('https://crm.example.com/x/{phone}/y', { phone: '..' }),
    'https://crm.example.com/x//y',
  );
  assert.equal(
    renderCrmUrl('https://crm.example.com/x/{queue}', { queue: '.' }),
    'https://crm.example.com/x/',
  );
  assert.equal(
    renderCrmUrl('https://crm.example.com/x/{queue}', { queue: '...' }),
    'https://crm.example.com/x/...',
  );
  assert.throws(() => renderCrmUrl('http://x/{phone}', {}));
});

test('a template that names only customer identifiers needs one of them', () => {
  assert.equal(lacksCrmIdentifier(['phone'], { phone: '' }), true);
  assert.equal(lacksCrmIdentifier(['phone', 'interactionId'], { interactionId: 'x' }), true);
  assert.equal(lacksCrmIdentifier(['phone', 'contactId'], { contactId: 'c' }), false);
  assert.equal(lacksCrmIdentifier(['interactionId'], {}), false);
  assert.equal(lacksCrmIdentifier([], {}), false);
});
