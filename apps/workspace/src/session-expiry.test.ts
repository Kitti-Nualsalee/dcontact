import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SESSION_WARNING_MS,
  isSessionEnding,
  nextDeadline,
  refreshTokenLifetimeMs,
  sessionEndsAt,
  wasSessionExtended,
} from './session-expiry.js';

const token = (claims: unknown) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

test('#1187 U7.3: the lifetime comes from the refresh token', () => {
  assert.equal(refreshTokenLifetimeMs(token({ iat: 1000, exp: 1600 })), 600_000);
});

test('#1187 U7.3: a token that does not say when it ends gives no deadline', () => {
  for (const value of [
    undefined,
    '',
    'opaque',
    'a.%%%.c',
    token(null),
    token({ exp: 1600 }),
    token({ iat: 1600, exp: 1600 }),
    token({ iat: 0, exp: '1600' }),
  ])
    assert.equal(refreshTokenLifetimeMs(value), undefined);
  assert.equal(sessionEndsAt('opaque', 5), undefined);
});

test('#1187 U7.3: the deadline counts from when the page received the token, not from its clock', () => {
  const issuedByAClockFarAhead = token({ iat: 9_000_000, exp: 9_000_600 });
  assert.equal(sessionEndsAt(issuedByAClockFarAhead, 50_000), 650_000);
});

test('#1187 U7.3: the warning covers the last 15 minutes and stops when the session is over', () => {
  const end = 10 * SESSION_WARNING_MS;
  assert.equal(isSessionEnding(undefined, 0), false);
  assert.equal(isSessionEnding(end, end - SESSION_WARNING_MS - 1), false);
  assert.equal(isSessionEnding(end, end - SESSION_WARNING_MS), true);
  assert.equal(isSessionEnding(end, end - 1), true);
  assert.equal(isSessionEnding(end, end), false);
});

test('#1187 U7.3: a sign-in that kept the old end is not a renewal', () => {
  assert.equal(wasSessionExtended(1_000_000, 1_000_900), false);
  assert.equal(wasSessionExtended(1_000_000, 2_000_000), true);
  assert.equal(wasSessionExtended(undefined, 2_000_000), true);
  assert.equal(wasSessionExtended(1_000_000, undefined), false);
});

test('an end that every refresh moves is the idle timeout, not the end of the sign-in', () => {
  const issued = (n: number) =>
    `h.${Buffer.from(JSON.stringify({ iat: 1000, exp: 1900, n })).toString('base64url')}.s`;
  const first = nextDeadline(undefined, issued(1), 0);
  assert.deepEqual([first.endsAt, first.rolling], [900_000, false]);
  assert.equal(nextDeadline(first, issued(1), 240_000), first);
  assert.equal(nextDeadline(first, issued(2), 240_000).rolling, true);
  // the same end measured again some milliseconds later
  assert.equal(nextDeadline(first, issued(3), 40).rolling, false);
});
