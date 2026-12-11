import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEVICE_MAX_FRAME_BYTES,
  isSupportedProtocol,
  parseDeviceMessage,
  parseHubMessage,
} from './protocol.js';

const DEVICE_ID = '5f0c2f9e-4c35-4a59-9d1f-0a6f1c2b3d4e';
const COMMAND_ID = '0b9d7f43-2a71-4c1a-8f42-6c3e5a7d9b10';

const hello = {
  type: 'hello',
  protocol: { major: 1, minor: 0 },
  accessToken: 'token',
  kind: 'desktop',
  label: 'Front desk PC',
  appVersion: '1.2.3',
  capabilities: ['sip', 'mute'],
};

test('parses a hello with and without a device id', () => {
  assert.deepEqual(parseDeviceMessage(JSON.stringify(hello)), hello);
  const again = parseDeviceMessage(JSON.stringify({ ...hello, deviceId: DEVICE_ID.toUpperCase() }));
  assert.equal(again?.type === 'hello' && again.deviceId, DEVICE_ID);
});

test('ignores capabilities it does not know and repeats, so a newer device still connects', () => {
  const parsed = parseDeviceMessage(
    JSON.stringify({ ...hello, capabilities: ['sip', 'video', 'sip', 'dtmf-info'] }),
  );
  assert.deepEqual(parsed?.type === 'hello' && parsed.capabilities, ['sip', 'dtmf-info']);
});

test('rejects a hello with an unknown field or kind, or capabilities that are not short strings', () => {
  for (const frame of [
    { ...hello, extra: true },
    { ...hello, kind: 'tablet' },
    { ...hello, capabilities: ['sip', 7] },
    { ...hello, capabilities: ['x'.repeat(33)] },
    { ...hello, capabilities: Array.from({ length: 17 }, (_, i) => `c${i}`) },
    { ...hello, appVersion: '1.0 beta' },
    { ...hello, deviceId: 'not-a-uuid' },
    { ...hello, protocol: { major: 1 } },
  ])
    assert.equal(parseDeviceMessage(JSON.stringify(frame)), undefined, JSON.stringify(frame));
});

test('parses status, heartbeat, ack and credential requests', () => {
  assert.deepEqual(
    parseDeviceMessage(
      JSON.stringify({
        type: 'status',
        sip: 'REGISTERED',
        microphone: 'READY',
        call: 'IDLE',
        muted: false,
      }),
    ),
    { type: 'status', sip: 'REGISTERED', microphone: 'READY', call: 'IDLE', muted: false },
  );
  assert.deepEqual(parseDeviceMessage('{"type":"heartbeat"}'), { type: 'heartbeat' });
  assert.deepEqual(
    parseDeviceMessage(
      JSON.stringify({ type: 'ack', commandId: COMMAND_ID, ok: false, reason: 'NO_CALL' }),
    ),
    { type: 'ack', commandId: COMMAND_ID, ok: false, reason: 'NO_CALL' },
  );
  assert.deepEqual(
    parseDeviceMessage(JSON.stringify({ type: 'credentials.request', requestId: COMMAND_ID })),
    { type: 'credentials.request', requestId: COMMAND_ID },
  );
  assert.deepEqual(
    parseDeviceMessage(JSON.stringify({ type: 'push.token', token: 'fcm:APA91b_x-1' })),
    { type: 'push.token', token: 'fcm:APA91b_x-1' },
  );
  assert.deepEqual(parseDeviceMessage(JSON.stringify({ type: 'push.token', token: null })), {
    type: 'push.token',
    token: null,
  });
});

test('rejects a push token that is missing, empty, too long or not token characters', () => {
  for (const token of [undefined, '', 'a b', '<x>', 'x'.repeat(4097), 7]) {
    assert.equal(
      parseDeviceMessage(
        JSON.stringify({ type: 'push.token', ...(token === undefined ? {} : { token }) }),
      ),
      undefined,
      String(token).slice(0, 10),
    );
  }
  assert.equal(
    parseDeviceMessage(JSON.stringify({ type: 'push.token', token: 'a', extra: 1 })),
    undefined,
  );
});

test('rejects malformed or oversized device frames', () => {
  for (const raw of [
    'not json',
    '[]',
    '{"type":"status","sip":"REGISTERED","microphone":"READY","call":"HOLD","muted":false}',
    '{"type":"ack","commandId":"x","ok":true}',
    `{"type":"ack","commandId":"${COMMAND_ID}","ok":true,"reason":"lower case"}`,
    '{"type":"heartbeat","extra":1}',
    '{"type":"unknown"}',
    JSON.stringify({ ...hello, label: 'x'.repeat(DEVICE_MAX_FRAME_BYTES) }),
  ])
    assert.equal(parseDeviceMessage(raw), undefined, raw);
  assert.equal(parseDeviceMessage({ type: 'heartbeat' }), undefined);
});

test('#1112 (1.2): welcome may offer the Phone line; anything but a boolean is refused', () => {
  const welcome = {
    type: 'welcome',
    protocol: { major: 1, minor: 2 },
    deviceId: DEVICE_ID,
    heartbeatIntervalMs: 15000,
    attachedLeaseId: null,
  };
  assert.deepEqual(parseHubMessage(JSON.stringify({ ...welcome, phoneLine: true })), {
    ...welcome,
    phoneLine: true,
  });
  assert.deepEqual(parseHubMessage(JSON.stringify({ ...welcome, phoneLine: false })), welcome);
  assert.equal(parseHubMessage(JSON.stringify({ ...welcome, phoneLine: 'yes' })), undefined);
});

test('parses Hub frames and ignores unknown ones', () => {
  assert.deepEqual(
    parseHubMessage(
      JSON.stringify({
        type: 'welcome',
        protocol: { major: 1, minor: 3 },
        deviceId: DEVICE_ID,
        heartbeatIntervalMs: 15000,
        attachedLeaseId: null,
      }),
    ),
    {
      type: 'welcome',
      protocol: { major: 1, minor: 3 },
      deviceId: DEVICE_ID,
      heartbeatIntervalMs: 15000,
      attachedLeaseId: null,
    },
  );
  assert.deepEqual(
    parseHubMessage(
      JSON.stringify({
        type: 'command',
        commandId: COMMAND_ID,
        action: 'hangup',
        interactionId: DEVICE_ID,
      }),
    ),
    { type: 'command', commandId: COMMAND_ID, action: 'hangup', interactionId: DEVICE_ID },
  );
  assert.equal(parseHubMessage('{"type":"future.feature"}'), undefined);
  assert.equal(
    parseHubMessage(
      JSON.stringify({
        type: 'command',
        commandId: COMMAND_ID,
        action: 'hold',
        interactionId: DEVICE_ID,
      }),
    ),
    undefined,
  );
});

test('supports only protocol major 1', () => {
  assert.equal(isSupportedProtocol({ major: 1, minor: 0 }), true);
  assert.equal(isSupportedProtocol({ major: 1, minor: 9 }), true);
  assert.equal(isSupportedProtocol({ major: 2, minor: 0 }), false);
  assert.equal(isSupportedProtocol({ major: 0, minor: 9 }), false);
});
