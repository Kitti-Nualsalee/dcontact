import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PreviewRuleError,
  afterAttempt,
  canMoveCampaign,
  localClock,
  parseSettings,
  windowOpen,
} from './preview-rules.js';

const valid = {
  name: ' Overdue December ',
  purpose: 'COLLECTION',
  windowDays: [5, 1, 2, 3, 4],
  windowFrom: '09:00',
  windowTo: '18:00',
  timezone: 'Asia/Bangkok',
  maxAttempts: 3,
  minGapMinutes: 180,
};

function field(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof PreviewRuleError);
    return error.field;
  }
  return assert.fail('expected a rule error');
}

test('campaign settings are read strictly', () => {
  assert.deepEqual(parseSettings(valid), {
    ...valid,
    name: 'Overdue December',
    windowDays: [1, 2, 3, 4, 5],
  });
  assert.equal(
    field(() => parseSettings({ ...valid, purpose: 'SPAM' })),
    'purpose',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, windowDays: [1, 1] })),
    'windowDays',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, windowDays: [8] })),
    'windowDays',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, windowTo: '08:00' })),
    'windowTo',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, timezone: '+07:00' })),
    'timezone',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, maxAttempts: 0 })),
    'maxAttempts',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, minGapMinutes: 1 })),
    'minGapMinutes',
  );
  assert.equal(
    field(() => parseSettings({ ...valid, name: '' })),
    'name',
  );
});

test('the window is read in the campaign time zone', () => {
  // Monday 4 January 2027, 02:00Z = 09:00 in Bangkok
  assert.deepEqual(localClock('Asia/Bangkok', new Date('2027-01-04T02:00:00Z')), {
    weekday: 1,
    time: '09:00',
  });
  const campaign = parseSettings(valid);
  assert.equal(windowOpen(campaign, new Date('2027-01-04T02:00:00Z')), true);
  assert.equal(windowOpen(campaign, new Date('2027-01-04T01:59:00Z')), false);
  // 18:00 Bangkok is the end, not inside
  assert.equal(windowOpen(campaign, new Date('2027-01-04T11:00:00Z')), false);
  // Saturday
  assert.equal(windowOpen(campaign, new Date('2027-01-09T03:00:00Z')), false);
});

test('campaign status moves', () => {
  assert.equal(canMoveCampaign('DRAFT', 'RUNNING'), true);
  assert.equal(canMoveCampaign('RUNNING', 'PAUSED'), true);
  assert.equal(canMoveCampaign('PAUSED', 'RUNNING'), true);
  assert.equal(canMoveCampaign('DRAFT', 'PAUSED'), false);
  assert.equal(canMoveCampaign('RUNNING', 'DRAFT'), false);
  assert.equal(canMoveCampaign('COMPLETED', 'RUNNING'), false);
  assert.equal(canMoveCampaign('RUNNING', 'COMPLETED'), true);
});

test('after an attempt: wrapped up, not connected, or skipped', () => {
  const campaign = { maxAttempts: 3, minGapMinutes: 180 };
  const now = new Date('2027-01-04T02:00:00Z');
  assert.deepEqual(
    afterAttempt(
      { kind: 'CONNECTED_WRAPPED', disposition: 'CUSTOMER_ASSISTED' },
      { attempts: 1 },
      campaign,
      now,
    ),
    {
      status: 'DONE',
      nextAttemptAt: null,
    },
  );
  assert.deepEqual(
    afterAttempt(
      { kind: 'CONNECTED_WRAPPED', disposition: 'CALLBACK_REQUESTED' },
      { attempts: 1 },
      campaign,
      now,
    ),
    { status: 'READY', nextAttemptAt: new Date('2027-01-04T05:00:00Z') },
  );
  assert.deepEqual(
    afterAttempt({ kind: 'NOT_CONNECTED' }, { attempts: 2 }, campaign, now).status,
    'READY',
  );
  assert.deepEqual(afterAttempt({ kind: 'NOT_CONNECTED' }, { attempts: 3 }, campaign, now), {
    status: 'EXHAUSTED',
    nextAttemptAt: null,
  });
  // a skip does not use an attempt and comes back after the gap
  assert.deepEqual(
    afterAttempt({ kind: 'SKIPPED', reason: 'NOT_NOW' }, { attempts: 3 }, campaign, now),
    {
      status: 'READY',
      nextAttemptAt: new Date('2027-01-04T05:00:00Z'),
    },
  );
});
