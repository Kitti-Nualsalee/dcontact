import assert from 'node:assert/strict';
import test from 'node:test';
import { CrmUrlError, parseCrmUrlInput } from './crm-url.js';

const parse = (change: Record<string, unknown>) =>
  parseCrmUrlInput({
    expectedRevision: 0,
    urlTemplate: 'https://crm.example.com/c?p={phone}',
    openOn: 'ANSWERED',
    ...change,
  });
const refused = (change: Record<string, unknown>, field: string, reason?: string) =>
  assert.throws(
    () => parse(change),
    (error) =>
      error instanceof CrmUrlError &&
      error.code === 'VALIDATION_FAILED' &&
      error.field === field &&
      error.reason === reason,
    JSON.stringify(change),
  );

test('#1340 an empty template switches the feature off and a valid one is kept trimmed', () => {
  assert.equal(parse({ urlTemplate: '   ' }).urlTemplate, '');
  assert.equal(
    parse({ urlTemplate: ' https://crm.example.com/{contactId} ' }).urlTemplate,
    'https://crm.example.com/{contactId}',
  );
  assert.equal(parse({ openOn: 'RINGING' }).openOn, 'RINGING');
});

test('#1340 the template and the moment are checked on save', () => {
  refused({ urlTemplate: 'http://crm.example.com/{phone}' }, 'urlTemplate', 'NOT_HTTPS');
  refused({ urlTemplate: 'https://u:p@crm.example.com/{phone}' }, 'urlTemplate', 'HAS_CREDENTIALS');
  refused({ urlTemplate: 'https://crm.example.com/{id}' }, 'urlTemplate', 'UNKNOWN_VARIABLE');
  refused({ urlTemplate: 7 }, 'urlTemplate', 'INVALID');
  refused({ openOn: 'NEVER' }, 'openOn', 'INVALID');
  refused({ extra: 1 }, 'extra');
  refused({ expectedRevision: -1 }, 'expectedRevision');
});
