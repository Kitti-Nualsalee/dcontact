import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEVICE_CLOSE,
  DEVICE_PROTOCOL_MAJOR,
  DEVICE_PROTOCOL_MINOR,
  parseDeviceMessage,
  type DeviceToHub,
  type HubToDevice,
} from './protocol.js';

/**
 * Device protocol v1 contract (ADR-039). Every device kind must pass these cases against a fake Hub.
 * A device under test is started with the Hub URL and a token, and stopped at the end of the case.
 */
export interface DeviceUnderTest {
  stop(): Promise<void>;
  /** makes the device present an incoming call (a SIP INVITE for a real device) */
  ring(): Promise<void>;
}

export type StartDevice = (input: { url: string; accessToken: string }) => Promise<DeviceUnderTest>;

export class FakeHub {
  readonly frames: DeviceToHub[] = [];
  readonly invalid: string[] = [];
  private readonly server: WebSocketServer;
  private socket: WebSocket | undefined;
  private waiters: Array<() => void> = [];
  connections = 0;

  private constructor(server: WebSocketServer) {
    this.server = server;
    server.on('connection', (socket) => {
      this.connections += 1;
      this.socket = socket;
      socket.on('message', (data) => {
        const raw = data.toString();
        const frame = parseDeviceMessage(raw);
        if (frame) this.frames.push(frame);
        else this.invalid.push(raw);
        for (const wake of this.waiters.splice(0)) wake();
      });
    });
  }

  static async start(): Promise<FakeHub> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    return new FakeHub(server);
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }

  send(message: HubToDevice | Record<string, unknown>): void {
    this.socket?.send(JSON.stringify(message));
  }

  close(code: number): void {
    this.socket?.close(code);
  }

  /** waits until a frame matches, or fails after `timeoutMs` */
  async waitFor<T extends DeviceToHub>(
    match: (frame: DeviceToHub) => frame is T,
    timeoutMs = 3000,
    from = 0,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.frames.slice(from).find(match);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('device did not send the expected frame in time');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async stop(): Promise<void> {
    for (const client of this.server.clients) client.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const is =
  <K extends DeviceToHub['type']>(type: K) =>
  (frame: DeviceToHub): frame is Extract<DeviceToHub, { type: K }> =>
    frame.type === type;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const TOKEN = 'contract-token';

async function welcome(hub: FakeHub, heartbeatIntervalMs = 1000) {
  const hello = await hub.waitFor(is('hello'));
  const deviceId = randomUUID();
  hub.send({
    type: 'welcome',
    protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
    deviceId,
    heartbeatIntervalMs,
    attachedLeaseId: null,
  });
  return { hello, deviceId };
}

export interface DeviceContractCase {
  name: string;
  /** rings the device: a real one needs SIP for it */
  needsCall?: boolean;
  run(hub: FakeHub, device: DeviceUnderTest): Promise<void>;
}

export const DEVICE_CONTRACT_CASES: readonly DeviceContractCase[] = [
  {
    name: 'sends a valid hello as the first frame with protocol major 1 and the given token',
    async run(hub) {
      const hello = await hub.waitFor(is('hello'));
      assert(hub.frames[0] === hello, 'hello must be the first frame');
      assert(hello.protocol.major === DEVICE_PROTOCOL_MAJOR, 'protocol major must be 1');
      assert(hello.accessToken === TOKEN, 'hello must carry the access token');
      assert(hub.invalid.length === 0, 'every frame must parse');
    },
  },
  {
    name: 'reports its status after welcome',
    async run(hub) {
      await welcome(hub);
      const status = await hub.waitFor(is('status'));
      assert(status.call === 'IDLE', 'a new device reports an idle call');
    },
  },
  {
    name: 'sends heartbeats at the interval the Hub gives',
    async run(hub) {
      await welcome(hub, 1000);
      const start = hub.frames.length;
      await hub.waitFor(is('heartbeat'), 2500, start);
    },
  },
  {
    name: 'acknowledges an accept of a ringing call exactly once and reports the call active',
    needsCall: true,
    async run(hub, device) {
      await welcome(hub);
      await hub.waitFor(is('status'));
      await device.ring();
      await hub.waitFor(
        (frame): frame is Extract<DeviceToHub, { type: 'status' }> =>
          frame.type === 'status' && frame.call === 'RINGING',
      );
      const commandId = randomUUID();
      hub.send({ type: 'command', commandId, action: 'accept', interactionId: randomUUID() });
      const ack = await hub.waitFor(
        (frame): frame is Extract<DeviceToHub, { type: 'ack' }> =>
          frame.type === 'ack' && frame.commandId === commandId,
      );
      assert(ack.ok, 'accepting a ringing call must succeed');
      await hub.waitFor(
        (frame): frame is Extract<DeviceToHub, { type: 'status' }> =>
          frame.type === 'status' && frame.call === 'ACTIVE',
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const acks = hub.frames.filter((frame) => frame.type === 'ack');
      assert(acks.length === 1, 'each command is acknowledged once');
    },
  },
  {
    name: 'acknowledges a command it cannot apply with ok false and an uppercase reason',
    async run(hub) {
      await welcome(hub);
      const commandId = randomUUID();
      hub.send({ type: 'command', commandId, action: 'accept', interactionId: randomUUID() });
      const ack = await hub.waitFor(
        (frame): frame is Extract<DeviceToHub, { type: 'ack' }> =>
          frame.type === 'ack' && frame.commandId === commandId,
      );
      assert(!ack.ok && /^[A-Z][A-Z0-9_]*$/.test(ack.reason ?? ''), 'a refusal names a reason');
    },
  },
  {
    name: 'ignores frames of an unknown type and keeps the connection',
    async run(hub) {
      await welcome(hub, 1000);
      hub.send({ type: 'future.feature', value: 1 });
      const start = hub.frames.length;
      await hub.waitFor(is('heartbeat'), 2500, start);
    },
  },
  {
    name: 'does not reconnect after the Hub closes with UNSUPPORTED',
    async run(hub) {
      await hub.waitFor(is('hello'));
      hub.send({ type: 'error', code: 'PROTOCOL_UNSUPPORTED' });
      hub.close(DEVICE_CLOSE.UNSUPPORTED);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert(hub.connections === 1, 'the device must not reconnect on its own');
    },
  },
];

/** runs one case with a fresh fake Hub and device */
export async function runDeviceContractCase(
  contractCase: DeviceContractCase,
  start: StartDevice,
): Promise<void> {
  const hub = await FakeHub.start();
  let device: DeviceUnderTest | undefined;
  try {
    device = await start({ url: hub.url, accessToken: TOKEN });
    await contractCase.run(hub, device);
  } finally {
    await device?.stop().catch(() => undefined);
    await hub.stop();
  }
}
