import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentApiError } from '../agent-api-error.js';
import {
  createVoiceDeviceApi,
  deviceCallActions,
  deviceListFull,
  deviceReadiness,
  type VoiceDevice,
} from './device-api.js';

const LEASE = '33333333-3333-4333-8333-333333333333';

function recorder(responses: Array<{ status: number; body?: unknown }>) {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const send = async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    const next = responses.shift() ?? { status: 200, body: {} };
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), {
      status: next.status,
    });
  };
  return { calls, api: createVoiceDeviceApi(send) };
}

test('list returns null when the Device Hub is off', async () => {
  const { api } = recorder([{ status: 404 }]);
  assert.equal(await api.list(), null);
});

test('attach and commands send the lease header and the expected device', async () => {
  const { api, calls } = recorder([
    { status: 200, body: { attachedDeviceId: 'd' } },
    { status: 200, body: { commandId: 'c', outcome: 'APPLIED' } },
  ]);
  await api.attach(LEASE, 'device-1', null);
  const result = await api.command(LEASE, {
    commandId: 'c',
    action: 'accept',
    interactionId: 'i',
  });
  assert.equal(result.outcome, 'APPLIED');
  assert.equal(calls[0]!.path, '/api/v1/workspace/agent/voice-devices/active');
  assert.equal(calls[0]!.init.method, 'PUT');
  assert.equal(
    (calls[0]!.init.headers as Record<string, string>)['x-work-session-lease-id'],
    LEASE,
  );
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    deviceId: 'device-1',
    expectedDeviceId: null,
  });
  assert.equal(calls[1]!.path, '/api/v1/workspace/agent/voice-devices/commands');
});

test('a refusal carries the server code', async () => {
  const { api } = recorder([{ status: 409, body: { code: 'VOICE_DEVICE_BUSY' } }]);
  await assert.rejects(api.attach(LEASE, 'x', null), (error: unknown) => {
    assert.ok(error instanceof AgentApiError);
    assert.equal(error.code, 'VOICE_DEVICE_BUSY');
    return true;
  });
});

const device = (patch: Partial<VoiceDevice> = {}): VoiceDevice => ({
  deviceId: 'd',
  kind: 'desktop',
  label: 'Desk',
  appVersion: '1.0.0',
  online: true,
  status: { sip: 'REGISTERED', microphone: 'READY', call: 'IDLE', muted: false },
  attached: true,
  lastSeenAt: new Date().toISOString(),
  ...patch,
});

test('call buttons follow the work state and the device', () => {
  assert.deepEqual(deviceCallActions({ state: 'ASSIGNED' }, device()), {
    accept: true,
    reject: true,
    hangup: false,
    mute: false,
  });
  assert.deepEqual(deviceCallActions({ state: 'ACTIVE' }, device()), {
    accept: false,
    reject: false,
    hangup: true,
    mute: true,
  });
  // an offline device cannot answer, but the server can still end the call
  assert.deepEqual(
    deviceCallActions({ state: 'ACTIVE' }, device({ online: false, status: null })),
    {
      accept: false,
      reject: false,
      hangup: true,
      mute: false,
    },
  );
  assert.deepEqual(deviceCallActions(null, device()), {
    accept: false,
    reject: false,
    hangup: false,
    mute: false,
  });
  assert.deepEqual(deviceCallActions({ state: 'ASSIGNED' }, undefined).accept, false);
});

test('#1359 a click-to-call that is dialling can be hung up, and muted once the D-Phone answered', () => {
  const dialling = { state: 'ASSIGNED' as const, clickToCall: true };
  const on = (call: 'IDLE' | 'RINGING' | 'ACTIVE') =>
    device({ status: { sip: 'REGISTERED', microphone: 'READY', call, muted: false } });
  assert.deepEqual(deviceCallActions(dialling, on('RINGING')), {
    accept: true,
    reject: true,
    hangup: true,
    mute: false,
  });
  assert.deepEqual(deviceCallActions(dialling, on('ACTIVE')), {
    accept: false,
    reject: false,
    hangup: true,
    mute: true,
  });
});

test('readiness names the first thing to fix', () => {
  assert.deepEqual(deviceReadiness(undefined), { state: 'NONE' });
  assert.deepEqual(deviceReadiness(device()), { state: 'READY' });
  assert.deepEqual(deviceReadiness(device({ online: false })), {
    state: 'NOT_READY',
    reason: 'OFFLINE',
  });
  assert.deepEqual(
    deviceReadiness(
      device({ status: { sip: 'REGISTERING', microphone: 'DENIED', call: 'IDLE', muted: false } }),
    ),
    { state: 'NOT_READY', reason: 'SIP' },
  );
  assert.deepEqual(
    deviceReadiness(
      device({ status: { sip: 'REGISTERED', microphone: 'DENIED', call: 'IDLE', muted: false } }),
    ),
    { state: 'NOT_READY', reason: 'MICROPHONE' },
  );
});

test('the list is full at the limit the server gives; an older API without a limit never says so', () => {
  const devices = [device(), device({ deviceId: 'other' })];
  assert.equal(deviceListFull({ devices, deviceLimit: 2 }), true);
  assert.equal(deviceListFull({ devices, deviceLimit: 3 }), false);
  assert.equal(deviceListFull({ devices }), false);
});
