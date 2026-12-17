import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import WebSocket from 'ws';
import {
  DEVICE_CLOSE,
  DEVICE_SOCKET_PATH,
  DeviceSimulator,
  parseHubMessage,
  type HubToDevice,
} from '@d-contact/device-protocol';
import {
  DEVICE_ACCEPT_ACK_WAIT_MS,
  DEVICE_ACK_WAIT_MS,
  InMemoryDeviceHubBus,
  VoiceDeviceHub,
} from './voice-device-hub.js';
import { PENDING_STALE_MS, VoiceDeviceError, type VoiceDeviceStore } from './voice-device-store.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const LEASE = '33333333-3333-4333-8333-333333333333';
const INTERACTION = '44444444-4444-4444-8444-444444444444';

/** an in-memory stand-in for the database side, enough for the socket behaviour */
class FakeStore {
  devices = new Map<string, { userId: string; kind: string; connectionId: string | null }>();
  seenStatus: unknown[] = [];
  disconnects: string[] = [];
  attachedDeviceId: string | null = null;
  recorded: Array<{ commandId: string; outcome: string }> = [];
  replay: unknown;

  async register(
    actor: { userId: string },
    input: { deviceId?: string; kind: string; connectionId: string; phoneLine?: boolean },
  ) {
    this.registerOptions.push(input.phoneLine);
    if (input.deviceId) {
      const known = this.devices.get(input.deviceId);
      if (!known || known.userId !== actor.userId) throw new VoiceDeviceError('DEVICE_UNKNOWN');
      known.connectionId = input.connectionId;
      return {
        deviceId: input.deviceId,
        attachedLeaseId: null,
        phoneLine: input.phoneLine === true,
      };
    }
    const deviceId = randomUUID();
    this.devices.set(deviceId, {
      userId: actor.userId,
      kind: input.kind,
      connectionId: input.connectionId,
    });
    return { deviceId, attachedLeaseId: null, phoneLine: input.phoneLine === true };
  }
  revokedLines: string[] = [];
  async revokePhoneLine(_actor: unknown, deviceId: string) {
    this.revokedLines.push(deviceId);
  }
  async seen(_actor: unknown, deviceId: string, connectionId: string, status?: unknown) {
    if (status) this.seenStatus.push(status);
    const held = this.devices.get(deviceId)?.connectionId === connectionId;
    return { held, attachedLeaseId: held && this.attachedDeviceId === deviceId ? LEASE : null };
  }
  async disconnected(_actor: unknown, deviceId: string, connectionId: string) {
    const device = this.devices.get(deviceId);
    if (device?.connectionId !== connectionId) return false;
    device.connectionId = null;
    this.disconnects.push(deviceId);
    return true;
  }
  credentialOptions: unknown[] = [];
  registerOptions: unknown[] = [];
  async issueCredentials(_actor: unknown, deviceId: string, options?: unknown) {
    this.credentialOptions.push(options);
    if (this.devices.get(deviceId)?.kind === 'simulator')
      throw new VoiceDeviceError('SIMULATOR_NO_SIP');
    return {
      leaseId: LEASE,
      extension: '1000',
      authorizationUsername: '1000',
      authorizationPassword: 'secret',
      sipDomain: 'tenant.test',
      wssUrl: 'wss://voice.test',
      telephonyNodeId: 'fs-test',
      iceServers: [],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
  }
  async planCommand() {
    if (this.replay) return { deviceId: '', replay: { commandId: 'x', result: this.replay } };
    if (!this.attachedDeviceId) throw new VoiceDeviceError('DEVICE_NOT_ATTACHED');
    return { deviceId: this.attachedDeviceId };
  }
  async recordCommand(_actor: unknown, commandId: string, result: { outcome: string }) {
    this.recorded.push({ commandId, outcome: result.outcome });
    return result;
  }
}

function verifier(token: string) {
  const [userId, role = 'agent', expires = '600000'] = token.split('|');
  if (!userId || userId === 'bad') return Promise.reject(new Error('invalid token'));
  return Promise.resolve({
    tenantId: TENANT,
    userId,
    roles: [role],
    expiresAt: new Date(Date.now() + Number(expires)),
  });
}

async function hubServer(
  t: TestContext,
  store: FakeStore,
  bus: InMemoryDeviceHubBus,
  options: Partial<ConstructorParameters<typeof VoiceDeviceHub>[3]> = {},
) {
  const hub = new VoiceDeviceHub(
    store as unknown as VoiceDeviceStore,
    { verifyHandshake: verifier },
    bus,
    { simulatorEnabled: true, ...options },
  );
  await hub.start();
  const server: Server = createServer();
  server.on('upgrade', (request, socket, head) => {
    if (!hub.upgrade(request, socket, head)) socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await hub.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${DEVICE_SOCKET_PATH}`;
  return { hub, url };
}

/** a raw client: sends the given frames and collects what the Hub answers until it closes */
async function raw(url: string, frames: unknown[]) {
  const socket = new WebSocket(url);
  const received: HubToDevice[] = [];
  socket.on('message', (data) => {
    const message = parseHubMessage(data.toString());
    if (message) received.push(message);
  });
  await once(socket, 'open');
  for (const frame of frames)
    socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  const [code] = (await once(socket, 'close')) as [number];
  return { code, received };
}

const hello = (accessToken: string, extra: Record<string, unknown> = {}) => ({
  type: 'hello',
  protocol: { major: 1, minor: 0 },
  accessToken,
  kind: 'desktop',
  label: 'Desk',
  appVersion: '1.0.0',
  capabilities: ['sip'],
  ...extra,
});

test('the Hub refuses a wrong first frame, an unsupported protocol, a bad token, a non-agent and a disabled simulator', async (t) => {
  const store = new FakeStore();
  const { url } = await hubServer(t, store, new InMemoryDeviceHubBus(), {
    simulatorEnabled: false,
  });
  assert.equal((await raw(url, [{ type: 'heartbeat' }])).code, DEVICE_CLOSE.INVALID_MESSAGE);
  assert.equal((await raw(url, ['not json'])).code, DEVICE_CLOSE.INVALID_MESSAGE);
  const old = await raw(url, [hello(AGENT, { protocol: { major: 2, minor: 0 } })]);
  assert.equal(old.code, DEVICE_CLOSE.UNSUPPORTED);
  assert.deepEqual(old.received, [{ type: 'error', code: 'PROTOCOL_UNSUPPORTED' }]);
  assert.equal((await raw(url, [hello('bad')])).code, DEVICE_CLOSE.INVALID_AUTH);
  assert.equal((await raw(url, [hello(`${AGENT}|supervisor`)])).code, DEVICE_CLOSE.FORBIDDEN);
  const sim = await raw(url, [hello(AGENT, { kind: 'simulator' })]);
  assert.equal(sim.code, DEVICE_CLOSE.FORBIDDEN);
  assert.deepEqual(sim.received, [{ type: 'error', code: 'SIMULATOR_DISABLED' }]);
  const unknown = await raw(url, [hello(AGENT, { deviceId: randomUUID() })]);
  assert.equal(unknown.code, DEVICE_CLOSE.FORBIDDEN);
  assert.equal(store.devices.size, 0);
});

test('a simulator gets welcome, reports status and is refused SIP credentials', async (t) => {
  const store = new FakeStore();
  const changed: string[] = [];
  const { hub, url } = await hubServer(t, store, new InMemoryDeviceHubBus(), {
    changed: (actor) => changed.push(actor.userId),
  });
  const events: unknown[] = [];
  const sim = new DeviceSimulator({
    url,
    accessToken: () => AGENT,
    onEvent: (e) => events.push(e),
  });
  await sim.connect();
  assert.ok(sim.deviceId && store.devices.has(sim.deviceId));
  assert.equal(hub.connectionCount, 1);
  sim.requestCredentials(randomUUID());
  await waitFor(() =>
    events.some((event) => (event as { type: string }).type === 'credentials.denied'),
  );
  assert.ok(events.some((e) => JSON.stringify(e).includes('SIMULATOR_NO_SIP')));
  await waitFor(() => store.seenStatus.length > 0);
  assert.ok(changed.length >= 1);
  await sim.close();
  await waitFor(() => store.disconnects.length === 1);
  assert.equal(hub.connectionCount, 0);
});

test('a command sent on one instance reaches the device on another and the ack comes back', async (t) => {
  const store = new FakeStore();
  const bus = new InMemoryDeviceHubBus();
  const a = await hubServer(t, store, bus);
  const b = await hubServer(t, store, bus);
  const sim = new DeviceSimulator({ url: a.url, accessToken: () => AGENT });
  await sim.connect();
  store.attachedDeviceId = sim.deviceId!;
  const input = {
    leaseId: LEASE,
    commandId: randomUUID(),
    action: 'accept' as const,
    interactionId: INTERACTION,
    correlationId: 'corr',
  };
  const actor = { tenantId: TENANT, userId: AGENT };
  assert.deepEqual(await b.hub.command(actor, input), {
    commandId: input.commandId,
    outcome: 'REFUSED',
    reason: 'NO_RINGING_CALL',
  });
  sim.ring();
  const accepted = await b.hub.command(actor, { ...input, commandId: randomUUID() });
  assert.equal(accepted.outcome, 'APPLIED');
  assert.equal(sim.current().call, 'ACTIVE');
  assert.deepEqual(
    store.recorded.map((row) => row.outcome),
    ['REFUSED', 'APPLIED'],
  );
  await sim.close();
});

test('#1187 an answer that takes longer than other commands is still reported as applied', async (t) => {
  const store = new FakeStore();
  const { hub, url } = await hubServer(t, store, new InMemoryDeviceHubBus());
  const socket = new WebSocket(url);
  t.after(() => socket.terminate());
  await once(socket, 'open');
  const welcome = new Promise<string>((resolve) =>
    socket.on('message', (data) => {
      const message = parseHubMessage(data.toString());
      if (message?.type === 'welcome') resolve(message.deviceId);
      if (message?.type === 'command')
        setTimeout(
          () =>
            socket.send(JSON.stringify({ type: 'ack', commandId: message.commandId, ok: true })),
          DEVICE_ACK_WAIT_MS + 300,
        );
    }),
  );
  socket.send(JSON.stringify(hello(AGENT)));
  store.attachedDeviceId = await welcome;
  const input = { leaseId: LEASE, interactionId: INTERACTION, correlationId: 'corr' };
  const actor = { tenantId: TENANT, userId: AGENT };
  const [accepted, muted] = await Promise.all([
    hub.command(actor, { ...input, commandId: randomUUID(), action: 'accept' }),
    hub.command(actor, { ...input, commandId: randomUUID(), action: 'mute' }),
  ]);
  assert.equal(accepted.outcome, 'APPLIED');
  assert.equal(muted.outcome, 'NO_ACK');
  assert.ok(DEVICE_ACCEPT_ACK_WAIT_MS < PENDING_STALE_MS);
});

test('hangup of a managed call is ended by the server; other calls go to the device', async (t) => {
  const store = new FakeStore();
  let managed: 'ENDED' | 'NOT_MANAGED' | 'NOT_ACTIVE' = 'ENDED';
  const { hub, url } = await hubServer(t, store, new InMemoryDeviceHubBus(), {
    managedHangup: async () => managed,
  });
  const sim = new DeviceSimulator({ url, accessToken: () => AGENT });
  await sim.connect();
  store.attachedDeviceId = sim.deviceId!;
  sim.ring();
  sim.answerLocally();
  const actor = { tenantId: TENANT, userId: AGENT };
  const input = {
    leaseId: LEASE,
    action: 'hangup' as const,
    interactionId: INTERACTION,
    correlationId: 'c',
  };
  const ended = await hub.command(actor, { ...input, commandId: randomUUID() });
  assert.equal(ended.outcome, 'ENDED_BY_SERVER');
  assert.equal(sim.current().call, 'ACTIVE', 'the server ended it; the device was not asked');
  managed = 'NOT_MANAGED';
  assert.equal(
    (await hub.command(actor, { ...input, commandId: randomUUID() })).outcome,
    'APPLIED',
  );
  assert.equal(sim.current().call, 'IDLE');
  managed = 'NOT_ACTIVE';
  await assert.rejects(
    hub.command(actor, { ...input, commandId: randomUUID() }),
    /INTERACTION_NOT_ACTIVE/,
  );
  store.replay = { commandId: 'earlier', outcome: 'APPLIED' };
  assert.deepEqual(await hub.command(actor, { ...input, commandId: randomUUID() }), store.replay);
  await sim.close();
});

test('the same device connecting again replaces the older socket, also across instances', async (t) => {
  const store = new FakeStore();
  const bus = new InMemoryDeviceHubBus();
  const a = await hubServer(t, store, bus);
  const b = await hubServer(t, store, bus);
  const first = new DeviceSimulator({ url: a.url, accessToken: () => AGENT });
  await first.connect();
  const second = new DeviceSimulator({
    url: b.url,
    accessToken: () => AGENT,
    deviceId: first.deviceId,
  });
  await second.connect();
  await waitFor(() => first.closedWith !== undefined);
  assert.equal(first.closedWith, DEVICE_CLOSE.REPLACED);
  assert.equal(a.hub.connectionCount, 0);
  assert.equal(b.hub.connectionCount, 1);
  // the replaced socket's close must not release the device the new socket holds
  assert.deepEqual(store.disconnects, []);
  await second.close();
});

test('a device whose token expired is closed', async (t) => {
  const store = new FakeStore();
  let now = Date.now();
  const { url } = await hubServer(t, store, new InMemoryDeviceHubBus(), { now: () => now });
  const sim = new DeviceSimulator({ url, accessToken: () => `${AGENT}|agent|1000` });
  await sim.connect();
  now += 2_000;
  await waitFor(() => sim.closedWith !== undefined, 7_000);
  assert.equal(sim.closedWith, DEVICE_CLOSE.INVALID_AUTH);
});

async function waitFor(condition: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('#1112 Phone line: a phone.use user who is not an Agent connects, is told so and asks for the Phone line', async (t) => {
  const store = new FakeStore();
  const { url } = await hubServer(t, store, new InMemoryDeviceHubBus());
  const socket = new WebSocket(url);
  const received: HubToDevice[] = [];
  socket.on('message', (data) => {
    const message = parseHubMessage(data.toString());
    if (message) received.push(message);
  });
  t.after(() => socket.terminate());
  await once(socket, 'open');
  socket.send(JSON.stringify(hello(`${AGENT}|phone.use`)));
  await waitFor(() => received.some((message) => message.type === 'welcome'));
  const welcome = received.find((message) => message.type === 'welcome');
  assert.equal(welcome?.type === 'welcome' && welcome.phoneLine, true);
  assert.deepEqual(store.registerOptions, [true]);
  socket.send(JSON.stringify({ type: 'credentials.request', requestId: randomUUID() }));
  await waitFor(() => received.some((message) => message.type === 'credentials'));
  assert.deepEqual(store.credentialOptions, [{ phoneLine: true }]);

  // losing phone.use with no other role: the device must sign in again
  socket.send(JSON.stringify({ type: 'auth.refresh', accessToken: `${AGENT}|supervisor` }));
  const [code] = (await once(socket, 'close')) as [number];
  assert.equal(code, DEVICE_CLOSE.FORBIDDEN);
});

test('#1112 Phone line: an Agent who loses phone.use keeps the device; the Phone line is revoked and it reconnects', async (t) => {
  const store = new FakeStore();
  const { url } = await hubServer(t, store, new InMemoryDeviceHubBus());
  const socket = new WebSocket(url);
  const received: HubToDevice[] = [];
  socket.on('message', (data) => {
    const message = parseHubMessage(data.toString());
    if (message) received.push(message);
  });
  t.after(() => socket.terminate());
  await once(socket, 'open');
  socket.send(JSON.stringify(hello(`${AGENT}|phone.use`)));
  await waitFor(() => received.some((message) => message.type === 'welcome'));
  socket.send(JSON.stringify({ type: 'auth.refresh', accessToken: `${AGENT}|agent` }));
  const [code] = (await once(socket, 'close')) as [number];
  // a normal close the device reconnects after, not a stop
  assert.equal(code, 1012);
  assert.equal(store.revokedLines.length, 1);
});

test('#1112 Phone line: credentials for a new line are not held back by the rate limit', async (t) => {
  const store = new FakeStore();
  const bus = new InMemoryDeviceHubBus();
  const { hub, url } = await hubServer(t, store, bus);
  const socket = new WebSocket(url);
  const received: HubToDevice[] = [];
  socket.on('message', (data) => {
    const message = parseHubMessage(data.toString());
    if (message) received.push(message);
  });
  t.after(() => socket.terminate());
  await once(socket, 'open');
  socket.send(JSON.stringify(hello(`${AGENT}|phone.use`)));
  await waitFor(() => received.some((message) => message.type === 'welcome'));
  const deviceId = [...store.devices.keys()][0]!;
  socket.send(JSON.stringify({ type: 'credentials.request', requestId: randomUUID() }));
  await waitFor(() => received.filter((message) => message.type === 'credentials').length === 1);
  // the same line again at once is a repeat
  socket.send(JSON.stringify({ type: 'credentials.request', requestId: randomUUID() }));
  await waitFor(() => received.some((message) => message.type === 'credentials.denied'));
  // attached to a lease: a new line, answered at once
  await hub.attachmentChanged(
    { tenantId: TENANT, userId: AGENT },
    { attachedDeviceId: deviceId, previousDeviceId: null, leaseId: LEASE, reason: 'switched' },
  );
  await waitFor(() => received.some((message) => message.type === 'attached'));
  socket.send(JSON.stringify({ type: 'credentials.request', requestId: randomUUID() }));
  await waitFor(() => received.filter((message) => message.type === 'credentials').length === 2);
});

test('#1112 Phone line: an Agent without phone.use gets no Phone line', async (t) => {
  const store = new FakeStore();
  const { url } = await hubServer(t, store, new InMemoryDeviceHubBus());
  const socket = new WebSocket(url);
  const received: HubToDevice[] = [];
  socket.on('message', (data) => {
    const message = parseHubMessage(data.toString());
    if (message) received.push(message);
  });
  t.after(() => socket.terminate());
  await once(socket, 'open');
  socket.send(JSON.stringify(hello(AGENT)));
  await waitFor(() => received.some((message) => message.type === 'welcome'));
  const welcome = received.find((message) => message.type === 'welcome');
  assert.equal(welcome?.type === 'welcome' && welcome.phoneLine, undefined);
  socket.send(JSON.stringify({ type: 'credentials.request', requestId: randomUUID() }));
  await waitFor(() => received.some((message) => message.type === 'credentials'));
  assert.deepEqual(store.credentialOptions, [{ phoneLine: false }]);
});
