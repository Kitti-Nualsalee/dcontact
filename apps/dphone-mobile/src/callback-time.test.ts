import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_AHEAD_MS,
  rescheduleFrom,
  slotIn,
  slotProblem,
  tomorrowMorning,
  withClock,
} from './callback-time';

const now = new Date(2026, 11, 31, 10, 2, 30);

test('a slot is one minute to 30 days ahead', () => {
  const ahead = (ms: number) => slotProblem(new Date(now.getTime() + ms), now);
  assert.equal(ahead(-1), 'tooSoon');
  assert.equal(ahead(59_999), 'tooSoon');
  assert.equal(ahead(60_000), undefined);
  assert.equal(ahead(MAX_AHEAD_MS), undefined);
  assert.equal(ahead(MAX_AHEAD_MS + 1), 'tooFar');
});

test('quick slots round up and cross the year', () => {
  assert.deepEqual(slotIn(30, now), new Date(2026, 11, 31, 10, 35));
  assert.deepEqual(slotIn(60, new Date(2026, 11, 31, 10, 0)), new Date(2026, 11, 31, 11, 0));
  assert.deepEqual(tomorrowMorning(now), new Date(2027, 0, 1, 9, 0));
});

test('rescheduling starts from the current time, or soon when it has passed', () => {
  const later = new Date(2027, 0, 5, 14, 20);
  assert.deepEqual(rescheduleFrom(later.toISOString(), now), later);
  assert.deepEqual(
    rescheduleFrom(new Date(2026, 11, 1).toISOString(), now),
    new Date(2026, 11, 31, 10, 20),
  );
});

test('the day and the clock are picked apart', () => {
  assert.deepEqual(
    withClock(new Date(2027, 1, 3, 8, 0), new Date(2026, 5, 6, 17, 45)),
    new Date(2027, 1, 3, 17, 45),
  );
});
