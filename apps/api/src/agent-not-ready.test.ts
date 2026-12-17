import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseAfterWork,
  parseAgentSelfState,
  stateChangedBy,
  systemNotReadyReason,
} from './agent-not-ready.js';

test('availability body: Ready/Offline must have no reason, Not Ready must have a code-shaped reason', () => {
  assert.deepEqual(parseAgentSelfState({ state: 'AVAILABLE' }), { state: 'AVAILABLE' });
  assert.deepEqual(parseAgentSelfState({ state: 'OFFLINE' }), { state: 'OFFLINE' });
  assert.deepEqual(parseAgentSelfState({ state: 'BREAK', reasonCode: 'LUNCH' }), {
    state: 'BREAK',
    reasonCode: 'LUNCH',
  });
  // identity comes from the token — other fields have no effect
  assert.deepEqual(parseAgentSelfState({ state: 'AVAILABLE', tenantId: 'x' }), {
    state: 'AVAILABLE',
  });
  // #1329 read without one; whether the tenant allows it is checked with the database
  assert.deepEqual(parseAgentSelfState({ state: 'BREAK' }), { state: 'BREAK' });
  for (const body of [
    undefined,
    null,
    [],
    { state: 'BUSY' },
    { state: 'BREAK', reasonCode: 'lunch' },
    { state: 'BREAK', reasonCode: null },
    { state: 'BREAK', reasonCode: 7 },
    { state: 'OFFLINE', reasonCode: 'LUNCH' },
    { state: 'AVAILABLE', reasonCode: 'LUNCH' },
  ])
    assert.equal(parseAgentSelfState(body), undefined, JSON.stringify(body));
});

test('after-work body: only Ready or Not Ready, with a reason or (#1329) without one', () => {
  assert.deepEqual(parseAfterWork({ state: 'AVAILABLE' }), { state: 'AVAILABLE' });
  assert.deepEqual(parseAfterWork({ state: 'BREAK', reasonCode: 'TRAINING' }), {
    state: 'BREAK',
    reasonCode: 'TRAINING',
  });
  assert.equal(parseAfterWork({ state: 'OFFLINE' }), undefined);
  assert.deepEqual(parseAfterWork({ state: 'BREAK' }), { state: 'BREAK' });
});

test('who changed the state: no actor = the system, themselves = Agent, someone else = Supervisor', () => {
  assert.equal(stateChangedBy(undefined, 'me'), 'SYSTEM');
  assert.equal(stateChangedBy({ actorUserId: null }, 'me'), 'SYSTEM');
  assert.equal(stateChangedBy({ actorUserId: 'me' }, 'me'), 'AGENT');
  assert.equal(stateChangedBy({ actorUserId: 'sup' }, 'me'), 'SUPERVISOR');
});

test('#1325 only a Not Ready the system set itself carries a system reason', () => {
  const log = { state: 'BREAK', actorUserId: null, reason: 'missed_offers' };
  assert.equal(systemNotReadyReason(log), 'MISSED_OFFERS');
  assert.equal(systemNotReadyReason({ ...log, reason: 'wrapup_auto_closed' }), 'WORK_CLOSED');
  // the cooldown of a queue ends by itself
  assert.equal(systemNotReadyReason({ ...log, reason: 'cooldown:1' }), undefined);
  assert.equal(systemNotReadyReason({ ...log, state: 'AVAILABLE' }), undefined);
  assert.equal(systemNotReadyReason({ ...log, actorUserId: 'sup' }), undefined);
  assert.equal(systemNotReadyReason(undefined), undefined);
});
