import assert from 'node:assert/strict';
import test from 'node:test';
import { showCallScreen, wrapupNeedsHangup, type ScreenInput } from './screen-choice';

const base: ScreenInput = {
  callLive: true,
  phoneCall: false,
  wrapup: { kind: 'voice', id: 'i1' },
  interactionId: 'i1',
};

test('the customer left while SIP is still up: wrap-up first, with an end-call control', () => {
  assert.equal(showCallScreen(base), false);
  assert.equal(wrapupNeedsHangup(base), true);
});

test('a live call without a wrap-up of this call keeps the call screen', () => {
  for (const input of [
    { ...base, wrapup: undefined },
    { ...base, phoneCall: true },
    { ...base, wrapup: { kind: 'chat' as const, id: 'i1' } },
    { ...base, wrapup: { kind: 'voice' as const, id: 'other' } },
  ]) {
    assert.equal(showCallScreen(input), true);
    assert.equal(wrapupNeedsHangup(input), false);
  }
});

test('an idle line shows no call screen and needs no end-call control', () => {
  const idle = { ...base, callLive: false };
  assert.deepEqual([showCallScreen(idle), wrapupNeedsHangup(idle)], [false, false]);
});
