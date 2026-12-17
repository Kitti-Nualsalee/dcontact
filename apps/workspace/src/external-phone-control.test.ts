import assert from 'node:assert/strict';
import test from 'node:test';
import {
  askDeviceHub,
  phoneControlModeFor,
  reduceExternalPhone,
  resolvePhoneControlMode,
  type ExternalPhonePhase,
} from './external-phone-control.js';

test('external control is opt-in; unknown config preserves browser phone mode', () => {
  assert.equal(resolvePhoneControlMode('external-simulator'), 'external-simulator');
  for (const value of [undefined, '', 'external', 'browser'])
    assert.equal(resolvePhoneControlMode(value), 'browser');
});

test('incoming → accept → hangup keeps the simulator reusable without business events', () => {
  let phase: ExternalPhonePhase = 'DISCONNECTED';
  for (const [action, expected] of [
    ['connect', 'IDLE'],
    ['incoming', 'RINGING'],
    ['accept', 'ACTIVE'],
    ['hangup', 'ENDED'],
    ['incoming', 'RINGING'],
    ['hangup', 'ENDED'],
  ] as const) {
    phase = reduceExternalPhone(phase, action);
    assert.equal(phase, expected);
  }
});

test('out-of-order controls have no effect and session loss clears local simulation', () => {
  assert.equal(reduceExternalPhone('DISCONNECTED', 'accept'), 'DISCONNECTED');
  assert.equal(reduceExternalPhone('IDLE', 'hangup'), 'IDLE');
  assert.equal(reduceExternalPhone('ACTIVE', 'incoming'), 'ACTIVE');
  assert.equal(reduceExternalPhone('ACTIVE', 'disconnect'), 'DISCONNECTED');
});

test('#1186: a system with Device Hub uses its controls whatever the build says', () => {
  assert.equal(phoneControlModeFor('browser', true), 'device-hub');
  assert.equal(phoneControlModeFor('chrome-extension', true), 'device-hub');
  assert.equal(phoneControlModeFor('external-simulator', true), 'external-simulator');
  assert.equal(phoneControlModeFor('browser', false), 'browser');
  assert.equal(phoneControlModeFor('chrome-extension', false), 'chrome-extension');
});

test('#1186: only an answer of the server decides; trouble asks again', async () => {
  const answer = (status: number, body: BodyInit = '{}') =>
    askDeviceHub(async () => new Response(body, { status }));
  assert.equal(await answer(200, '{"devices":[]}'), true);
  assert.equal(await answer(404), false);
  assert.equal(await answer(403), false);
  assert.equal(await answer(404, '{"message":"Cannot GET","statusCode":404}'), false);
  assert.equal(await answer(404, '{"code":"AGENT_NOT_FOUND"}'), true);
  for (const body of ['<!doctype html>', '{}', 'null'])
    assert.equal(await answer(200, body), 'refused');
  for (const status of [401, 429, 500, 503]) assert.equal(await answer(status), 'refused');
  assert.equal(
    await askDeviceHub(async () => {
      throw new TypeError('offline');
    }),
    'unreachable',
  );
});
