import assert from 'node:assert/strict';
import test from 'node:test';
import { PreviewApiError, type PreviewRecord } from './preview-api.js';
import { dialableNumbers, inCall, previewErrorKey } from './preview-model.js';

const record = (overrides: Partial<PreviewRecord> = {}): PreviewRecord => ({
  id: 'r1',
  campaignId: 'c1',
  contactId: 'k1',
  status: 'HELD',
  attempts: 0,
  nextAttemptAt: null,
  lastReasonCode: null,
  lastDisposition: null,
  version: 2,
  campaign: { id: 'c1', name: 'Overdue', purpose: 'COLLECTION', maxAttempts: 3 },
  contactName: 'Customer',
  numbers: [
    { identityId: 'n1', value: '+6621234567', dialable: false },
    { identityId: 'n2', value: '1203', dialable: true },
  ],
  customerVisible: true,
  heldUntil: null,
  interactionId: null,
  ...overrides,
});

test('API refusals map to the message the Agent sees', () => {
  assert.equal(previewErrorKey(new PreviewApiError(409, 'VERSION_CONFLICT')), 'changed');
  assert.equal(previewErrorKey(new PreviewApiError(409, 'NOT_HELD')), 'changed');
  assert.equal(previewErrorKey(new PreviewApiError(404, 'RECORD_NOT_FOUND')), 'gone');
  assert.equal(previewErrorKey(new PreviewApiError(409, 'NO_WORK_SESSION')), 'noSession');
  assert.equal(previewErrorKey(new PreviewApiError(409, 'STATUS_NOT_ALLOWED')), 'campaignStopped');
  assert.equal(previewErrorKey(new PreviewApiError(400, 'NUMBER_NOT_DIALABLE')), 'notDialable');
  assert.equal(previewErrorKey(new PreviewApiError(500, 'PREVIEW_REQUEST_FAILED')), 'failed');
  assert.equal(previewErrorKey(new PreviewApiError(403, 'CUSTOMER_NOT_ALLOWED')), 'notAllowed');
  assert.equal(previewErrorKey(new Error('network')), 'failed');
});

test('only internal numbers are offered and a record in a call waits', () => {
  assert.deepEqual(
    dialableNumbers(record()).map((number) => number.identityId),
    ['n2'],
  );
  assert.equal(inCall(record()), false);
  assert.equal(inCall(record({ status: 'DIALING' })), true);
  assert.equal(inCall(record({ status: 'CONNECTED' })), true);
  assert.equal(inCall(null), false);
});

test('#1129 a record whose numbers are all blocked says why', async () => {
  const { noDialableKey } = await import('./preview-model.js');
  const blocked = (blockedReason: 'EXTERNAL_DIALING_DISABLED' | 'NUMBER_NOT_ALLOWED' | null) =>
    record({
      numbers: [{ identityId: 'n1', value: '0812345678', dialable: false, blockedReason }],
    });
  assert.equal(noDialableKey(blocked('EXTERNAL_DIALING_DISABLED')), 'noDialableExternalDisabled');
  assert.equal(noDialableKey(blocked('NUMBER_NOT_ALLOWED')), 'noDialableNotAllowed');
  assert.equal(noDialableKey(blocked(null)), 'noDialable');
  assert.equal(
    previewErrorKey(new PreviewApiError(409, 'EXTERNAL_DIALING_DISABLED')),
    'externalDisabled',
  );
  assert.equal(previewErrorKey(new PreviewApiError(400, 'NUMBER_NOT_ALLOWED')), 'numberNotAllowed');
});
