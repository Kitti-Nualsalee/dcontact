import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorResponse, type User } from 'oidc-client-ts';
import { RenewalIncomplete, renewInPopup } from './session-renewal.js';

function manager(options: { popup?: Error; refresh?: Error; refreshToken?: string }) {
  const calls: string[] = [];
  const user = { refresh_token: options.refreshToken } as User;
  const answer = (name: string, error?: Error) => async () => {
    calls.push(name);
    if (error) throw error;
    return user;
  };
  return {
    calls,
    stopSilentRenew: () => void calls.push('stop'),
    startSilentRenew: () => void calls.push('start'),
    getUser: async () => user,
    signinPopup: answer('popup', options.popup),
    signinSilent: answer('refresh', options.refresh),
  };
}

const closed = new Error('popup closed');

test('the automatic refresh rests while the popup is open and starts again afterwards', async () => {
  const fake = manager({ refreshToken: 'r' });
  await renewInPopup(fake)('/');
  assert.deepEqual(fake.calls, ['stop', 'popup', 'start']);
});

test('a closed popup with a sign-in that still works is a plain failure', async () => {
  const fake = manager({ popup: closed, refreshToken: 'r' });
  await assert.rejects(renewInPopup(fake)('/'), closed);
  assert.deepEqual(fake.calls, ['stop', 'popup', 'refresh', 'start']);
});

test('a popup that went away after the session started over is reported as incomplete', async () => {
  const refresh = new ErrorResponse({ error: 'invalid_grant' });
  const fake = manager({ popup: closed, refresh, refreshToken: 'r' });
  await assert.rejects(renewInPopup(fake)('/'), RenewalIncomplete);
  assert.equal(fake.calls.at(-1), 'start');
});

test('being offline says nothing about the old sign-in', async () => {
  const fake = manager({
    popup: closed,
    refresh: new TypeError('fetch failed'),
    refreshToken: 'r',
  });
  await assert.rejects(renewInPopup(fake)('/'), closed);
});
