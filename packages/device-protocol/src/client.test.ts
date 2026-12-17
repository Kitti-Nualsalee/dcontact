import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import WebSocket from 'ws';
import {
  DEVICE_CONTRACT_CASES,
  DEVICE_PROTOCOL_MAJOR,
  DEVICE_PROTOCOL_MINOR,
  FakeHub,
  runDeviceContractCase,
  type DeviceToHub,
  type SipCredentialLease,
  type StartDevice,
} from './index.js';
import { DeviceClient, type SipPort, type SocketLike } from './client.js';

class FakeSip implements SipPort {
  readonly calls: string[] = [];
  failRegister = false;
  async configure(lease: SipCredentialLease) {
    this.calls.push(`configure:${lease.leaseId}`);
  }
  async register() {
    this.calls.push('register');
    if (this.failRegister) throw new Error('register failed');
  }
  async unregister() {
    this.calls.push('unregister');
  }
  async accept() {
    this.calls.push('accept');
  }
  async reject() {
    this.calls.push('reject');
  }
  async hangup() {
    this.calls.push('hangup');
  }
  setMuted(muted: boolean) {
    this.calls.push(muted ? 'mute' : 'unmute');
  }
}

const openSocket = (url: string) => new WebSocket(url) as unknown as SocketLike;

function client(url: string, sip: SipPort = new FakeSip(), token = 'contract-token') {
  return new DeviceClient({
    hubUrl: url,
    accessToken: async () => token,
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip,
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [50],
  });
}

const startDesktop: StartDevice = async ({ url, accessToken }) => {
  const sip = new FakeSip();
  const device = client(url, sip, accessToken);
  device.start();
  return {
    stop: () => device.stop(),
    ring: async () => device.sipRinging(),
  };
};

for (const contractCase of DEVICE_CONTRACT_CASES) {
  test(`desktop device contract: ${contractCase.name}`, () =>
    runDeviceContractCase(contractCase, startDesktop));
}

const is =
  <K extends DeviceToHub['type']>(type: K) =>
  (frame: DeviceToHub): frame is Extract<DeviceToHub, { type: K }> =>
    frame.type === type;

function lease(leaseId: string): SipCredentialLease {
  return {
    leaseId,
    extension: '1001',
    authorizationUsername: 'agent-1001',
    authorizationPassword: 'not-a-real-secret',
    sipDomain: 'tenant.example',
    wssUrl: 'wss://sip.example/ws',
    telephonyNodeId: 'node-1',
    iceServers: [],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

async function welcomed(hub: FakeHub, attachedLeaseId: string | null = null) {
  const hello = await hub.waitFor(is('hello'));
  const deviceId = randomUUID();
  hub.send({
    type: 'welcome',
    protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
    deviceId,
    heartbeatIntervalMs: 1000,
    attachedLeaseId,
  });
  return { hello, deviceId };
}

async function until(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('hello carries kind desktop and the SIP capability, and keeps the deviceId from welcome', async () => {
  const hub = await FakeHub.start();
  const ids: string[] = [];
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => 'token',
    label: 'D-Phone macOS',
    appVersion: '0.1.0',
    sip: new FakeSip(),
    microphone: async () => 'READY',
    openSocket,
    onDeviceId: (id) => ids.push(id ?? 'forgotten'),
  });
  try {
    device.start();
    const { hello, deviceId } = await welcomed(hub);
    assert.equal(hello.kind, 'desktop');
    assert.ok(hello.capabilities.includes('sip'));
    assert.equal(hello.deviceId, undefined);
    await until(() => device.snapshot().connection === 'ONLINE');
    assert.deepEqual(ids, [deviceId]);
    assert.equal(device.snapshot().deviceId, deviceId);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('attached: requests credentials, registers SIP and reports REGISTERED; detached unregisters', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await welcomed(hub);
    const leaseId = randomUUID();
    hub.send({ type: 'attached', leaseId });
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await hub.waitFor(
      (frame): frame is Extract<DeviceToHub, { type: 'status' }> =>
        frame.type === 'status' && frame.sip === 'REGISTERED',
    );
    assert.deepEqual(sip.calls, [`configure:${leaseId}`, 'register']);
    assert.equal(device.snapshot().attached, true);

    hub.send({ type: 'detached', reason: 'released' });
    await until(() => sip.calls.includes('unregister'));
    await until(() => device.snapshot().sip === 'UNREGISTERED');
    assert.equal(device.snapshot().attached, false);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('welcome with an attached lease registers right away', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('credentials for another request id are ignored', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await welcomed(hub);
    const leaseId = randomUUID();
    hub.send({ type: 'attached', leaseId });
    await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: randomUUID(), lease: lease(leaseId) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(sip.calls, []);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('a failed SIP registration reports FAILED with a reason', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  sip.failRegister = true;
  const device = client(hub.url, sip);
  try {
    device.start();
    await welcomed(hub);
    const leaseId = randomUUID();
    hub.send({ type: 'attached', leaseId });
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await hub.waitFor(
      (frame): frame is Extract<DeviceToHub, { type: 'status' }> =>
        frame.type === 'status' && frame.sip === 'FAILED',
    );
    assert.equal(device.snapshot().sipError, 'SIP_REGISTER_FAILED');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('a redelivered command is acknowledged with the first result and applied once', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await welcomed(hub);
    device.sipRinging();
    const commandId = randomUUID();
    const interactionId = randomUUID();
    hub.send({ type: 'command', commandId, action: 'accept', interactionId });
    hub.send({ type: 'command', commandId, action: 'accept', interactionId });
    await until(() => hub.frames.filter((frame) => frame.type === 'ack').length === 1);
    hub.send({ type: 'command', commandId, action: 'accept', interactionId });
    await until(() => hub.frames.filter((frame) => frame.type === 'ack').length === 2);
    const acks = hub.frames.filter(is('ack'));
    assert.ok(
      acks.every((ack) => ack.ok),
      JSON.stringify(acks),
    );
    assert.equal(sip.calls.filter((call) => call === 'accept').length, 1);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('mute applies only to an active call', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await welcomed(hub);
    assert.deepEqual(await device.toggleMute(), { ok: false, reason: 'NO_CALL' });
    device.sipRinging();
    assert.deepEqual(await device.answer(), { ok: true });
    assert.deepEqual(await device.toggleMute(), { ok: true });
    assert.equal(device.snapshot().muted, true);
    assert.deepEqual(await device.toggleMute(), { ok: true });
    assert.deepEqual(sip.calls, ['accept', 'mute', 'unmute']);
    assert.deepEqual(await device.hangUp(), { ok: true });
    assert.equal(device.snapshot().call, 'IDLE');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('accept is refused while the microphone is denied', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => 'token',
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip,
    microphone: async () => 'DENIED',
    openSocket,
  });
  try {
    device.start();
    await welcomed(hub);
    await until(() => device.snapshot().microphone === 'DENIED');
    device.sipRinging();
    assert.deepEqual(await device.answer(), { ok: false, reason: 'MICROPHONE_NOT_READY' });
    assert.deepEqual(sip.calls, []);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('reconnects after a heartbeat timeout and keeps SIP registered for the same lease', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    const leaseId = randomUUID();
    const { deviceId } = await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');

    const before = hub.frames.length;
    hub.close(4408);
    const hello = await hub.waitFor(is('hello'), 2000, before);
    assert.equal(hello.deviceId, deviceId);
    hub.send({
      type: 'welcome',
      protocol: { major: 1, minor: 0 },
      deviceId,
      heartbeatIntervalMs: 1000,
      attachedLeaseId: leaseId,
    });
    await until(() => device.snapshot().connection === 'ONLINE');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      hub.frames.slice(before).filter((frame) => frame.type === 'credentials.request').length,
      0,
    );
    assert.deepEqual(sip.calls, [`configure:${leaseId}`, 'register']);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('REVOKED stops the client, releases SIP and does not reconnect', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    hub.close(4410);
    await until(() => device.snapshot().connection === 'STOPPED');
    assert.equal(device.snapshot().stopReason, 'REVOKED');
    assert.ok(sip.calls.includes('unregister'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(hub.connections, 1);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('INVALID_AUTH retries once with a forced token refresh, then asks for sign-in', async () => {
  const hub = await FakeHub.start();
  const forced: boolean[] = [];
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async (options) => {
      forced.push(options?.force === true);
      return 'token';
    },
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip: new FakeSip(),
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [20],
  });
  try {
    device.start();
    await hub.waitFor(is('hello'));
    hub.close(4401);
    await until(() => hub.frames.filter((frame) => frame.type === 'hello').length === 2);
    hub.close(4401);
    await until(() => device.snapshot().connection === 'STOPPED');
    assert.equal(device.snapshot().stopReason, 'AUTH');
    assert.ok(forced.includes(true));
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('auth.refresh is sent when the token is refreshed', async () => {
  const hub = await FakeHub.start();
  const device = client(hub.url);
  try {
    device.start();
    await welcomed(hub);
    await until(() => device.snapshot().connection === 'ONLINE');
    device.tokenRefreshed('fresh-token');
    const refresh = await hub.waitFor(is('auth.refresh'));
    assert.equal(refresh.accessToken, 'fresh-token');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('a token that cannot be had right now retries instead of signing out', async () => {
  const hub = await FakeHub.start();
  let calls = 0;
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => {
      calls += 1;
      if (calls === 1) throw new Error('identity provider down');
      return 'token';
    },
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip: new FakeSip(),
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [20],
  });
  try {
    device.start();
    await hub.waitFor(is('hello'), 3000);
    assert.notEqual(device.snapshot().connection, 'STOPPED');
    assert.equal(hub.connections, 2);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('an unknown stored deviceId is forgotten and the device registers again without it', async () => {
  const hub = await FakeHub.start();
  const ids: (string | null)[] = [];
  const stored = randomUUID();
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => 'token',
    deviceId: stored,
    onDeviceId: (id) => ids.push(id),
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip: new FakeSip(),
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [20],
  });
  try {
    device.start();
    const first = await hub.waitFor(is('hello'));
    assert.equal(first.deviceId, stored);
    hub.send({ type: 'error', code: 'DEVICE_UNKNOWN' });
    hub.close(4403);
    await until(() => hub.frames.filter((frame) => frame.type === 'hello').length === 2);
    const second = hub.frames.filter(is('hello'))[1];
    assert.equal(second?.deviceId, undefined);
    assert.deepEqual(ids, [null]);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('a full device list stops with its own reason, and a retry registers once there is room', async () => {
  const hub = await FakeHub.start();
  const device = client(hub.url);
  try {
    device.start();
    await hub.waitFor(is('hello'));
    hub.send({ type: 'error', code: 'DEVICE_LIMIT' });
    hub.close(4403);
    await until(() => device.snapshot().connection === 'STOPPED');
    assert.equal(device.snapshot().stopReason, 'DEVICE_LIMIT');
    device.start();
    await until(() => hub.frames.filter(is('hello')).length === 2);
    // another refusal after that is not mistaken for a full list
    hub.send({ type: 'error', code: 'AGENT_ROLE_REQUIRED' });
    hub.close(4403);
    await until(() => device.snapshot().stopReason === 'FORBIDDEN');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('one credentials request per lease even when welcome and attached repeat it', async () => {
  const hub = await FakeHub.start();
  const device = client(hub.url);
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    hub.send({ type: 'attached', leaseId });
    await hub.waitFor(is('credentials.request'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(hub.frames.filter((frame) => frame.type === 'credentials.request').length, 1);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('auth.refresh is held back until the Hub has welcomed the device', async () => {
  const hub = await FakeHub.start();
  const device = client(hub.url);
  try {
    device.start();
    await hub.waitFor(is('hello'));
    device.tokenRefreshed('early-token');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(hub.frames.filter((frame) => frame.type === 'auth.refresh').length, 0);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('SIP lost during a call re-registers only after the call ends', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => 'token',
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip,
    microphone: async () => 'READY',
    openSocket,
  });
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    device.sipRinging();
    await device.answer();
    device.sipLost();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sip.calls.filter((call) => call === 'unregister').length, 0);
    assert.equal(device.snapshot().call, 'ACTIVE');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('the Hub coming back during a call never re-registers under it; it does once the call ends', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => 'token',
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip,
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [20],
  });
  const count = (call: string) => sip.calls.filter((item) => item === call).length;
  const receive = (message: unknown) =>
    (device as unknown as { receive(message: unknown): void }).receive(message);
  try {
    device.start();
    const leaseId = randomUUID();
    const { deviceId } = await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    device.sipRinging();
    await device.answer();
    device.sipLost();
    receive({ type: 'welcome', deviceId, heartbeatIntervalMs: 1000, attachedLeaseId: leaseId });
    receive({ type: 'attached', leaseId });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(count('unregister'), 0);
    assert.equal(count('register'), 1);
    assert.equal(device.snapshot().call, 'ACTIVE');
    device.sipEnded();
    assert.equal(device.snapshot().sip, 'REGISTERING');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1187 the Hub closing on an expired sign-in keeps the call while no new token can be had', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  let signedIn = true;
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => {
      if (!signedIn) throw new Error('signed in again after the call');
      return 'token';
    },
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip,
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [20],
  });
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    device.sipRinging();
    await device.answer();
    signedIn = false;
    hub.close(4401);
    await until(() => hub.connections >= 3);
    assert.equal(device.snapshot().call, 'ACTIVE');
    assert.equal(device.snapshot().connection, 'RECONNECTING');
    assert.equal(sip.calls.filter((call) => call === 'unregister').length, 0);
    const hellos = () => hub.frames.filter((frame) => frame.type === 'hello').length;
    const before = hellos();
    signedIn = true;
    await until(() => hellos() > before);
    assert.equal(device.snapshot().call, 'ACTIVE');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1187 the Hub refusing the sign-in again and again keeps the call; a new sign-in brings the device back', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  const hellos = () => hub.frames.filter((frame) => frame.type === 'hello').length;
  const refuse = async () => {
    const before = hellos();
    hub.close(4401);
    await until(() => hellos() > before);
  };
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    device.sipRinging();
    await device.answer();
    for (let round = 0; round < 3; round += 1) await refuse();
    assert.equal(device.snapshot().call, 'ACTIVE');
    assert.equal(sip.calls.filter((call) => call === 'unregister').length, 0);

    device.sipEnded();
    hub.close(4401);
    await until(() => device.snapshot().connection === 'STOPPED');
    assert.equal(device.snapshot().stopReason, 'AUTH');

    const before = hellos();
    device.tokenRefreshed('a-new-sign-in');
    await until(() => hellos() > before);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1187 a sign-in refused during the call is settled as soon as the call ends', async () => {
  const hub = await FakeHub.start();
  const device = new DeviceClient({
    hubUrl: hub.url,
    accessToken: async () => 'refused',
    label: 'D-Phone test',
    appVersion: '0.1.0',
    sip: new FakeSip(),
    microphone: async () => 'READY',
    openSocket,
    backoffMs: [20, 60_000],
  });
  const hellos = () => hub.frames.filter((frame) => frame.type === 'hello').length;
  try {
    device.start();
    await welcomed(hub);
    await until(() => device.snapshot().connection === 'ONLINE');
    device.sipRinging();
    await device.answer();
    hub.close(4401);
    await until(() => hellos() === 2);
    hub.close(4401);
    await until(() => device.snapshot().connection === 'RECONNECTING');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(hellos(), 2, 'the next retry is a minute away');
    device.sipEnded();
    await until(() => hellos() === 3);
    hub.close(4401);
    await until(() => device.snapshot().connection === 'STOPPED');
    assert.equal(device.snapshot().stopReason, 'AUTH');

    // signing out at that moment: a token on its way does not start the device again
    const stopping = device.stop();
    device.tokenRefreshed('late');
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hellos(), 3);
    assert.equal(device.snapshot().stopReason, 'SIGNED_OUT');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('a new token after signing out does not bring the device back', async () => {
  const hub = await FakeHub.start();
  const device = client(hub.url);
  try {
    device.start();
    await welcomed(hub);
    await device.stop();
    device.tokenRefreshed('late');
    assert.equal(device.snapshot().connection, 'STOPPED');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('SIP lost while ringing stops the ringing', async () => {
  const hub = await FakeHub.start();
  const device = client(hub.url);
  try {
    device.start();
    const leaseId = randomUUID();
    await welcomed(hub, leaseId);
    const request = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: request.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    device.sipRinging();
    device.sipLost();
    assert.equal(device.snapshot().call, 'IDLE');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1112 Phone line: without a lease the device registers the Phone line, switches to a lease and back', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await hub.waitFor(is('hello'));
    const deviceId = randomUUID();
    hub.send({
      type: 'welcome',
      protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
      deviceId,
      heartbeatIntervalMs: 1000,
      attachedLeaseId: null,
      phoneLine: true,
    });
    const first = await hub.waitFor(is('credentials.request'));
    // the Hub answers the Phone line with the device id in place of a lease id
    hub.send({ type: 'credentials', requestId: first.requestId, lease: lease(deviceId) });
    await until(() => device.snapshot().sip === 'REGISTERED');
    assert.deepEqual(sip.calls, [`configure:${deviceId}`, 'register']);
    assert.equal(device.snapshot().attached, false);
    assert.equal(device.snapshot().phoneLine, true);

    const leaseId = randomUUID();
    const seen = hub.frames.length;
    hub.send({ type: 'attached', leaseId });
    const second = await hub.waitFor(is('credentials.request'), 3000, seen);
    hub.send({ type: 'credentials', requestId: second.requestId, lease: lease(leaseId) });
    await until(
      () => sip.calls.includes(`configure:${leaseId}`) && sip.calls.at(-1) === 'register',
    );
    assert.deepEqual(sip.calls.slice(2), ['unregister', `configure:${leaseId}`, 'register']);

    const back = hub.frames.length;
    hub.send({ type: 'detached', reason: 'released' });
    const third = await hub.waitFor(is('credentials.request'), 3000, back);
    hub.send({ type: 'credentials', requestId: third.requestId, lease: lease(deviceId) });
    await until(() => sip.calls.filter((call) => call === `configure:${deviceId}`).length === 2);
    await until(() => device.snapshot().sip === 'REGISTERED');
    assert.equal(device.snapshot().attached, false);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1112 Phone line: a Hub that does not offer it leaves the device unregistered without a lease', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await welcomed(hub);
    await until(() => device.snapshot().connection === 'ONLINE');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(hub.frames.filter(is('credentials.request')).length, 0);
    assert.equal(device.snapshot().sip, 'UNREGISTERED');
    // the app can tell the user there is no Phone line rather than wait for one
    assert.equal(device.snapshot().phoneLine, false);
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1112 Phone line: released from a lease but refused the Phone line, the device drops the lease registration', async () => {
  const hub = await FakeHub.start();
  const sip = new FakeSip();
  const device = client(hub.url, sip);
  try {
    device.start();
    await hub.waitFor(is('hello'));
    const leaseId = randomUUID();
    hub.send({
      type: 'welcome',
      protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
      deviceId: randomUUID(),
      heartbeatIntervalMs: 1000,
      attachedLeaseId: leaseId,
      phoneLine: true,
    });
    const first = await hub.waitFor(is('credentials.request'));
    hub.send({ type: 'credentials', requestId: first.requestId, lease: lease(leaseId) });
    await until(() => device.snapshot().sip === 'REGISTERED');

    const seen = hub.frames.length;
    hub.send({ type: 'detached', reason: 'released' });
    const second = await hub.waitFor(is('credentials.request'), 3000, seen);
    hub.send({
      type: 'credentials.denied',
      requestId: second.requestId,
      code: 'PHONE_LINE_UNAVAILABLE',
    });
    await until(() => sip.calls.includes('unregister'));
    assert.equal(device.snapshot().sip, 'FAILED');
  } finally {
    await device.stop();
    await hub.stop();
  }
});

test('#1112 push token: sent after welcome to a 1.3 Hub, again when it changes, and never to an older Hub', async () => {
  for (const minor of [3, 2]) {
    const hub = await FakeHub.start();
    const device = client(hub.url, new FakeSip());
    try {
      device.setPushToken('token-a');
      device.start();
      await hub.waitFor(is('hello'));
      hub.send({
        type: 'welcome',
        protocol: { major: DEVICE_PROTOCOL_MAJOR, minor },
        deviceId: randomUUID(),
        heartbeatIntervalMs: 1000,
        attachedLeaseId: null,
      });
      await until(() => device.snapshot().connection === 'ONLINE');
      device.setPushToken('token-b');
      device.setPushToken('token-b');
      device.setPushToken(null);
      await hub.waitFor(is('heartbeat'));
      const tokens = hub.frames
        .filter((frame) => frame.type === 'push.token')
        .map((frame) => (frame as { token: string | null }).token);
      assert.deepEqual(tokens, minor >= 3 ? ['token-a', 'token-b', null] : [], `minor ${minor}`);
    } finally {
      await device.stop();
      await hub.stop();
    }
  }
});
