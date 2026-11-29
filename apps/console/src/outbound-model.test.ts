import assert from 'node:assert/strict';
import test from 'node:test';
import { OutboundApiError } from './outbound/api.js';
import {
  DEFAULT_FORM,
  editable,
  nextStatuses,
  outboundErrorKey,
  readForm,
} from './outbound/model.js';

test('#1086 the campaign form names every field to fix and sends sorted days', () => {
  assert.deepEqual(readForm({ ...DEFAULT_FORM, maxAttempts: '0', windowTo: '08:00' }, 80), {
    ok: false,
    fields: ['name', 'ownerTeamId', 'queueId', 'windowTo', 'maxAttempts'],
  });
  const read = readForm(
    {
      ...DEFAULT_FORM,
      name: '  Overdue  ',
      ownerTeamId: 'team',
      queueId: 'queue',
      windowDays: [5, 1, 3],
      minGapMinutes: '30',
    },
    80,
  );
  assert.ok(read.ok);
  assert.deepEqual(read.settings, {
    name: 'Overdue',
    ownerTeamId: 'team',
    queueId: 'queue',
    purpose: 'SERVICE',
    windowDays: [1, 3, 5],
    windowFrom: '09:00',
    windowTo: '18:00',
    timezone: 'Asia/Bangkok',
    maxAttempts: 3,
    minGapMinutes: 30,
  });
  assert.equal(readForm({ ...DEFAULT_FORM, minGapMinutes: '4' }, 80).ok, false);
});

test('#1086 status moves and edits follow the server rules', () => {
  assert.deepEqual(nextStatuses('DRAFT'), ['RUNNING', 'COMPLETED']);
  assert.deepEqual(nextStatuses('RUNNING'), ['PAUSED', 'COMPLETED']);
  assert.deepEqual(nextStatuses('COMPLETED'), []);
  assert.equal(editable('RUNNING'), false);
  assert.equal(editable('PAUSED'), true);
});

test('#1086 API refusals read as messages', () => {
  assert.equal(outboundErrorKey(new OutboundApiError(401)), 'signIn');
  assert.equal(outboundErrorKey(new OutboundApiError(409, 'VERSION_CONFLICT')), 'changed');
  assert.equal(outboundErrorKey(new OutboundApiError(400, 'QUEUE_NOT_VOICE', 'queueId')), 'queue');
  assert.equal(outboundErrorKey(new OutboundApiError(403, 'TEAM_REQUIRED')), 'noTeam');
  assert.equal(outboundErrorKey(new OutboundApiError(403)), 'forbidden');
  assert.equal(outboundErrorKey(new Error('network')), 'failed');
});
