/**
 * Owner: Agent Workspace — Device Hub (#1100, ADR-039)
 *
 * Holds the WSS connections of external softphones and relays commands from Softphone control to the attached
 * device. Instances share commands and acknowledgements over a bus (Redis in deployments); the database is the
 * authority for which device is attached and online.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Prisma } from '@d-contact/db';
import type { Redis } from 'ioredis';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEVICE_CLOSE,
  DEVICE_HEARTBEAT_INTERVAL_MS,
  DEVICE_HEARTBEAT_TIMEOUT_MS,
  DEVICE_HELLO_TIMEOUT_MS,
  DEVICE_MAX_FRAME_BYTES,
  DEVICE_PROTOCOL_MAJOR,
  DEVICE_PROTOCOL_MINOR,
  DEVICE_SOCKET_PATH,
  isSupportedProtocol,
  parseDeviceMessage,
  type DeviceCommandAction,
  type DeviceToHub,
  type HubToDevice,
} from '@d-contact/device-protocol';
import { PHONE_ROLE } from './phone-api.js';
import {
  VoiceDeviceError,
  type VoiceDeviceActor,
  type VoiceDeviceStore,
} from './voice-device-store.js';

export const VOICE_DEVICE_HUB = Symbol('VOICE_DEVICE_HUB');

/** how long a command waits for the device's ack before the API answers without it */
export const DEVICE_ACK_WAIT_MS = 3_000;
/**
 * Answering takes longer: the device opens the microphone and may wait up to 5 s for ICE (sip.js) on a network that
 * does not reach the TURN server. Stays below PENDING_STALE_MS, after which a second accept would be let through
 */
export const DEVICE_ACCEPT_ACK_WAIT_MS = 8_000;
/** a heartbeat writes last_seen_at at most this often; a status change always writes */
const SEEN_WRITE_MS = 10_000;
const CREDENTIALS_MIN_INTERVAL_MS = 5_000;

export interface DeviceIdentityVerifier {
  verifyHandshake(accessToken: string): Promise<{
    tenantId: string;
    userId: string;
    roles: readonly string[];
    expiresAt: Date;
  }>;
}

export type DeviceAck = { ok: boolean; reason?: string };

export type DeviceBusMessage =
  | { kind: 'deliver'; tenantId: string; userId: string; deviceId: string; message: HubToDevice }
  | {
      kind: 'ack';
      tenantId: string;
      deviceId: string;
      commandId: string;
      ok: boolean;
      reason?: string;
    }
  | { kind: 'close'; tenantId: string; deviceId: string; code: number; except?: string };

/** fan-out between API instances; every instance receives every message, including its own */
export interface DeviceHubBus {
  publish(message: DeviceBusMessage): Promise<void>;
  subscribe(handler: (message: DeviceBusMessage) => void): Promise<void>;
  close(): Promise<void>;
}

export class InMemoryDeviceHubBus implements DeviceHubBus {
  private readonly handlers: Array<(message: DeviceBusMessage) => void> = [];
  async publish(message: DeviceBusMessage): Promise<void> {
    for (const handler of this.handlers) handler(structuredClone(message));
  }
  async subscribe(handler: (message: DeviceBusMessage) => void): Promise<void> {
    this.handlers.push(handler);
  }
  async close(): Promise<void> {
    this.handlers.length = 0;
  }
}

const BUS_CHANNEL = 'dc:v1:device-hub';

export class RedisDeviceHubBus implements DeviceHubBus {
  constructor(
    private readonly publisher: Redis,
    private readonly subscriber: Redis,
  ) {}
  async publish(message: DeviceBusMessage): Promise<void> {
    await this.publisher.publish(BUS_CHANNEL, JSON.stringify(message));
  }
  async subscribe(handler: (message: DeviceBusMessage) => void): Promise<void> {
    this.subscriber.on('message', (channel, raw) => {
      if (channel !== BUS_CHANNEL) return;
      let message: DeviceBusMessage;
      try {
        message = JSON.parse(raw) as DeviceBusMessage;
      } catch {
        return; // a malformed bus message is dropped; the sender logs its own failures
      }
      handler(message);
    });
    await this.subscriber.subscribe(BUS_CHANNEL);
  }
  async close(): Promise<void> {
    await this.subscriber.quit().catch(() => undefined);
    await this.publisher.quit().catch(() => undefined);
  }
}

/** #1112: a normal close (1012 service restart): the device reconnects and its welcome no longer offers the Phone line */
const PHONE_LINE_ENDED_CLOSE = 1012;

interface Connection {
  socket: WebSocket;
  actor: VoiceDeviceActor;
  deviceId: string;
  connectionId: string;
  expiresAt: Date;
  lastFrameAt: number;
  lastSeenWriteAt: number;
  attachedLeaseId: string | null;
  correlationId: string;
  lastCredentialsAt: number;
  /** #1112: `phone.use` and a tenant with Phone at sign-in: the device holds the Phone line while not on a lease */
  phoneLine: boolean;
  /** the line of the last credentials issued: a lease id or `phone-line` */
  lastCredentialsLine: string | null;
}

export interface VoiceDeviceHubDiagnostic {
  event:
    | 'voice_device.connected'
    | 'voice_device.rejected'
    | 'voice_device.closed'
    | 'voice_device.command'
    | 'voice_device.bus_failed';
  tenantId?: string;
  kind?: string;
  code?: string;
  action?: string;
  outcome?: string;
}

export interface CommandResult {
  commandId: string;
  outcome: 'APPLIED' | 'REFUSED' | 'NO_ACK' | 'ENDED_BY_SERVER';
  reason?: string;
}

export class VoiceDeviceHub {
  private readonly sockets = new WebSocketServer({
    noServer: true,
    maxPayload: DEVICE_MAX_FRAME_BYTES,
  });
  private readonly connections = new Map<string, Connection>();
  private readonly ackWaiters = new Map<string, (ack: DeviceAck) => void>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: VoiceDeviceStore,
    private readonly verifier: DeviceIdentityVerifier,
    private readonly bus: DeviceHubBus,
    private readonly options: {
      simulatorEnabled: boolean;
      /** tells the Agent's Workspace to read the device list again */
      changed?: (actor: VoiceDeviceActor) => void;
      /** ends an ACTIVE managed call from the server (managed runtime); unset = always ask the device */
      managedHangup?: (input: {
        tenantId: string;
        interactionId: string;
        agentId: string;
      }) => Promise<'ENDED' | 'NOT_ACTIVE' | 'NOT_MANAGED'>;
      diagnostics?: { write(event: VoiceDeviceHubDiagnostic): void };
      now?: () => number;
    },
  ) {
    this.sockets.on('connection', (socket, request: IncomingMessage) =>
      this.accept(socket, request),
    );
  }

  get simulatorEnabled(): boolean {
    return this.options.simulatorEnabled;
  }

  async start(): Promise<void> {
    await this.bus.subscribe((message) => this.onBus(message));
    this.timer = setInterval(() => this.checkConnections(), 5_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const connection of this.connections.values()) connection.socket.close(1001);
    await this.bus.close();
  }

  /** `upgrade` handler for the HTTP server: returns false when the path is not the device socket */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = (request.url ?? '').split('?')[0];
    if (path !== DEVICE_SOCKET_PATH) return false;
    this.sockets.handleUpgrade(request, socket, head, (webSocket) =>
      this.sockets.emit('connection', webSocket, request),
    );
    return true;
  }

  /** after an attach, switch, detach or revoke committed: tell the devices concerned */
  async attachmentChanged(
    actor: VoiceDeviceActor,
    change: {
      attachedDeviceId: string | null;
      previousDeviceId: string | null;
      leaseId: string;
      reason: 'switched' | 'released' | 'revoked';
    },
  ): Promise<void> {
    if (change.previousDeviceId && change.previousDeviceId !== change.attachedDeviceId)
      await this.deliver(actor, change.previousDeviceId, {
        type: 'detached',
        reason: change.reason,
      });
    if (change.attachedDeviceId && change.attachedDeviceId !== change.previousDeviceId)
      await this.deliver(actor, change.attachedDeviceId, {
        type: 'attached',
        leaseId: change.leaseId,
      });
    this.options.changed?.(actor);
  }

  async revoked(actor: VoiceDeviceActor, deviceId: string): Promise<void> {
    await this.publish({
      kind: 'close',
      tenantId: actor.tenantId,
      deviceId,
      code: DEVICE_CLOSE.REVOKED,
    });
    this.options.changed?.(actor);
  }

  /** a command from Softphone control. Waits briefly for the device's ack */
  async command(
    actor: VoiceDeviceActor,
    input: {
      leaseId: string | null;
      commandId: string;
      action: DeviceCommandAction;
      interactionId: string;
      correlationId: string;
      /** #1112: `interactionId` names a Phone call; the device applies commands to its current call either way */
      phoneCall?: boolean;
    },
  ): Promise<CommandResult> {
    const plan = await this.store.planCommand(actor, input);
    if (plan.replay) return plan.replay.result as unknown as CommandResult;
    const finish = (result: Omit<CommandResult, 'commandId'>) =>
      this.finish(actor, input.action, { commandId: input.commandId, ...result });
    try {
      if (input.action === 'hangup' && !input.phoneCall && this.options.managedHangup) {
        const ended = await this.options.managedHangup({
          tenantId: actor.tenantId,
          interactionId: input.interactionId,
          agentId: actor.userId,
        });
        if (ended === 'NOT_ACTIVE') {
          await finish({ outcome: 'REFUSED', reason: 'INTERACTION_NOT_ACTIVE' });
          throw new VoiceDeviceError('INTERACTION_NOT_ACTIVE');
        }
        if (ended === 'ENDED') return await finish({ outcome: 'ENDED_BY_SERVER' });
      }
      const ack = this.waitForAck(
        actor.tenantId,
        plan.deviceId,
        input.commandId,
        input.action === 'accept' ? DEVICE_ACCEPT_ACK_WAIT_MS : DEVICE_ACK_WAIT_MS,
      );
      await this.deliver(actor, plan.deviceId, {
        type: 'command',
        commandId: input.commandId,
        action: input.action,
        interactionId: input.interactionId,
      });
      const answer = await ack;
      return await finish({
        outcome: !answer ? 'NO_ACK' : answer.ok ? 'APPLIED' : 'REFUSED',
        ...(answer?.reason ? { reason: answer.reason } : {}),
      });
    } catch (error) {
      // the result is unknown: record it so the reservation does not block a retry
      if (!(error instanceof VoiceDeviceError))
        await finish({ outcome: 'NO_ACK' }).catch(() => undefined);
      throw error;
    }
  }

  /** for tests: the number of device sockets this instance holds */
  get connectionCount(): number {
    return this.connections.size;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async finish(
    actor: VoiceDeviceActor,
    action: DeviceCommandAction,
    result: CommandResult,
  ): Promise<CommandResult> {
    const stored = await this.store.recordCommand(actor, result.commandId, {
      ...result,
    } as unknown as Prisma.InputJsonObject);
    this.diagnose({
      event: 'voice_device.command',
      tenantId: actor.tenantId,
      action,
      outcome: result.outcome,
    });
    return stored as unknown as CommandResult;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private accept(socket: WebSocket, request: IncomingMessage) {
    const supplied = request.headers['x-correlation-id'];
    const correlationId =
      typeof supplied === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied)
        ? supplied
        : randomUUID();
    let connection: Connection | undefined;
    let helloSeen = false;
    let queue = Promise.resolve();
    const helloTimer = setTimeout(
      () => socket.close(DEVICE_CLOSE.INVALID_MESSAGE, 'hello timeout'),
      DEVICE_HELLO_TIMEOUT_MS,
    );
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        socket.close(DEVICE_CLOSE.INVALID_MESSAGE, 'binary frame');
        return;
      }
      const frame = parseDeviceMessage(data.toString());
      if (!frame) {
        this.reject(socket, 'INVALID_MESSAGE', DEVICE_CLOSE.INVALID_MESSAGE);
        return;
      }
      // frames of one socket are handled in order
      queue = queue.then(async () => {
        try {
          if (!helloSeen) {
            if (frame.type !== 'hello') {
              this.reject(socket, 'HELLO_REQUIRED', DEVICE_CLOSE.INVALID_MESSAGE);
              return;
            }
            helloSeen = true;
            clearTimeout(helloTimer);
            connection = await this.hello(socket, frame, correlationId);
            return;
          }
          if (connection) await this.frame(connection, frame);
        } catch (error) {
          this.reject(socket, 'INTERNAL', 1011);
          console.error('[device-hub] frame failed', error);
        }
      });
    });
    socket.on('close', () => {
      clearTimeout(helloTimer);
      void queue.then(() => this.closed(connection));
    });
    socket.on('error', () => socket.terminate());
  }

  private reject(socket: WebSocket, code: string, closeCode: number, tenantId?: string) {
    this.diagnose({ event: 'voice_device.rejected', code, ...(tenantId ? { tenantId } : {}) });
    this.send(socket, { type: 'error', code });
    socket.close(closeCode, code);
  }

  private async hello(
    socket: WebSocket,
    hello: Extract<DeviceToHub, { type: 'hello' }>,
    correlationId: string,
  ): Promise<Connection | undefined> {
    if (!isSupportedProtocol(hello.protocol)) {
      this.reject(socket, 'PROTOCOL_UNSUPPORTED', DEVICE_CLOSE.UNSUPPORTED);
      return;
    }
    let identity: Awaited<ReturnType<DeviceIdentityVerifier['verifyHandshake']>>;
    try {
      identity = await this.verifier.verifyHandshake(hello.accessToken);
    } catch {
      this.reject(socket, 'INVALID_AUTH', DEVICE_CLOSE.INVALID_AUTH);
      return;
    }
    // #1112 (ADR-040 option B): a Phone user who is not an Agent connects for the Phone line only
    const phoneRole = identity.roles.includes(PHONE_ROLE);
    if (!identity.roles.includes('agent') && !phoneRole) {
      this.reject(socket, 'AGENT_ROLE_REQUIRED', DEVICE_CLOSE.FORBIDDEN, identity.tenantId);
      return;
    }
    if (hello.kind === 'simulator' && !this.options.simulatorEnabled) {
      this.reject(socket, 'SIMULATOR_DISABLED', DEVICE_CLOSE.FORBIDDEN, identity.tenantId);
      return;
    }
    const actor = { tenantId: identity.tenantId, userId: identity.userId };
    const connectionId = randomUUID();
    let registered: { deviceId: string; attachedLeaseId: string | null; phoneLine?: boolean };
    try {
      registered = await this.store.register(actor, {
        ...(hello.deviceId ? { deviceId: hello.deviceId } : {}),
        kind: hello.kind,
        label: hello.label,
        appVersion: hello.appVersion,
        capabilities: hello.capabilities,
        connectionId,
        correlationId,
        phoneLine: phoneRole,
      });
    } catch (error) {
      if (!(error instanceof VoiceDeviceError)) throw error;
      this.reject(
        socket,
        error.code,
        error.code === 'DEVICE_REVOKED' ? DEVICE_CLOSE.REVOKED : DEVICE_CLOSE.FORBIDDEN,
        actor.tenantId,
      );
      return;
    }
    // the role and a tenant with Phone: only then does the device hold the Phone line
    const phoneLine = registered.phoneLine === true;
    if (socket.readyState !== socket.OPEN) {
      await this.store.disconnected(actor, registered.deviceId, connectionId, correlationId);
      return;
    }
    // the same device connected again: the older socket (here or on another instance) is replaced
    const older = this.connections.get(registered.deviceId);
    if (older) {
      this.connections.delete(registered.deviceId);
      this.reject(older.socket, 'REPLACED', DEVICE_CLOSE.REPLACED);
    }
    await this.publish({
      kind: 'close',
      tenantId: actor.tenantId,
      deviceId: registered.deviceId,
      code: DEVICE_CLOSE.REPLACED,
      except: connectionId,
    });
    const now = this.now();
    const connection: Connection = {
      socket,
      actor,
      deviceId: registered.deviceId,
      connectionId,
      expiresAt: identity.expiresAt,
      lastFrameAt: now,
      lastSeenWriteAt: now,
      attachedLeaseId: registered.attachedLeaseId,
      correlationId,
      lastCredentialsAt: 0,
      phoneLine,
      lastCredentialsLine: null,
    };
    this.connections.set(registered.deviceId, connection);
    this.send(socket, {
      type: 'welcome',
      protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
      deviceId: registered.deviceId,
      heartbeatIntervalMs: DEVICE_HEARTBEAT_INTERVAL_MS,
      attachedLeaseId: registered.attachedLeaseId,
      phoneLine,
    });
    this.diagnose({ event: 'voice_device.connected', tenantId: actor.tenantId, kind: hello.kind });
    this.options.changed?.(actor);
    return connection;
  }

  private async frame(connection: Connection, frame: DeviceToHub) {
    const now = this.now();
    connection.lastFrameAt = now;
    switch (frame.type) {
      case 'hello':
        this.reject(connection.socket, 'HELLO_REPEATED', DEVICE_CLOSE.INVALID_MESSAGE);
        return;
      case 'auth.refresh': {
        let identity: Awaited<ReturnType<DeviceIdentityVerifier['verifyHandshake']>>;
        try {
          identity = await this.verifier.verifyHandshake(frame.accessToken);
        } catch {
          this.reject(connection.socket, 'INVALID_AUTH', DEVICE_CLOSE.INVALID_AUTH);
          return;
        }
        if (
          identity.tenantId !== connection.actor.tenantId ||
          identity.userId !== connection.actor.userId ||
          (!identity.roles.includes('agent') && !identity.roles.includes(PHONE_ROLE))
        ) {
          this.reject(connection.socket, 'IDENTITY_CHANGED', DEVICE_CLOSE.FORBIDDEN);
          return;
        }
        // an Agent who lost `phone.use` keeps the device for customer work: the Phone line ends, and the device
        // reconnects to hear so in its next welcome (a reconnect keeps the SIP of a lease and any call on it)
        if (connection.phoneLine && !identity.roles.includes(PHONE_ROLE)) {
          connection.phoneLine = false;
          await this.store.revokePhoneLine(connection.actor, connection.deviceId);
          connection.socket.close(PHONE_LINE_ENDED_CLOSE, 'PHONE_LINE_ENDED');
          return;
        }
        connection.expiresAt = identity.expiresAt;
        return;
      }
      case 'status':
        return this.seen(connection, {
          sip: frame.sip,
          microphone: frame.microphone,
          call: frame.call,
          muted: frame.muted,
        });
      case 'heartbeat':
        if (now - connection.lastSeenWriteAt >= SEEN_WRITE_MS) await this.seen(connection);
        return;
      case 'ack':
        await this.publish({
          kind: 'ack',
          tenantId: connection.actor.tenantId,
          deviceId: connection.deviceId,
          commandId: frame.commandId,
          ok: frame.ok,
          ...(frame.reason ? { reason: frame.reason } : {}),
        });
        return;
      case 'push.token':
        // #1112: a token from another kind of device, or from a connection that lost the device, is ignored
        await this.store.setPushToken(
          connection.actor,
          connection.deviceId,
          connection.connectionId,
          frame.token,
        );
        return;
      case 'credentials.request': {
        // every request rotates the password: one per few seconds is plenty for a device. Switching between the
        // Phone line and a lease is not a repeat: the device must register the new line at once (#1112)
        const line = connection.attachedLeaseId ?? 'phone-line';
        if (
          line === connection.lastCredentialsLine &&
          now - connection.lastCredentialsAt < CREDENTIALS_MIN_INTERVAL_MS
        ) {
          this.send(connection.socket, {
            type: 'credentials.denied',
            requestId: frame.requestId,
            code: 'TOO_MANY_REQUESTS',
          });
          return;
        }
        connection.lastCredentialsAt = now;
        connection.lastCredentialsLine = line;
        try {
          const lease = await this.store.issueCredentials(connection.actor, connection.deviceId, {
            phoneLine: connection.phoneLine,
          });
          this.send(connection.socket, { type: 'credentials', requestId: frame.requestId, lease });
        } catch (error) {
          const code = error instanceof VoiceDeviceError ? error.code : 'CREDENTIALS_UNAVAILABLE';
          this.send(connection.socket, {
            type: 'credentials.denied',
            requestId: frame.requestId,
            code,
          });
        }
        return;
      }
    }
  }

  private async seen(connection: Connection, reported?: Parameters<VoiceDeviceStore['seen']>[3]) {
    connection.lastSeenWriteAt = this.now();
    const result = await this.store.seen(
      connection.actor,
      connection.deviceId,
      connection.connectionId,
      reported,
    );
    if (!result.held) {
      connection.socket.close(DEVICE_CLOSE.REPLACED, 'REPLACED');
      return;
    }
    if (result.attachedLeaseId !== connection.attachedLeaseId) {
      const previous = connection.attachedLeaseId;
      connection.attachedLeaseId = result.attachedLeaseId;
      if (result.attachedLeaseId)
        this.send(connection.socket, { type: 'attached', leaseId: result.attachedLeaseId });
      else if (previous) this.send(connection.socket, { type: 'detached', reason: 'lease_closed' });
    }
    if (reported) this.options.changed?.(connection.actor);
  }

  private async closed(connection: Connection | undefined) {
    if (!connection) return;
    if (this.connections.get(connection.deviceId) === connection)
      this.connections.delete(connection.deviceId);
    const released = await this.store
      .disconnected(
        connection.actor,
        connection.deviceId,
        connection.connectionId,
        connection.correlationId,
      )
      .catch((error: unknown) => {
        console.error('[device-hub] disconnect failed', error);
        return false;
      });
    this.diagnose({ event: 'voice_device.closed', tenantId: connection.actor.tenantId });
    if (released) this.options.changed?.(connection.actor);
  }

  private checkConnections() {
    const now = this.now();
    for (const connection of this.connections.values()) {
      if (connection.expiresAt.getTime() <= now)
        this.reject(connection.socket, 'TOKEN_EXPIRED', DEVICE_CLOSE.INVALID_AUTH);
      else if (now - connection.lastFrameAt > DEVICE_HEARTBEAT_TIMEOUT_MS)
        this.reject(connection.socket, 'HEARTBEAT_TIMEOUT', DEVICE_CLOSE.HEARTBEAT_TIMEOUT);
    }
  }

  private async deliver(actor: VoiceDeviceActor, deviceId: string, message: HubToDevice) {
    await this.publish({
      kind: 'deliver',
      tenantId: actor.tenantId,
      userId: actor.userId,
      deviceId,
      message,
    });
  }

  private async publish(message: DeviceBusMessage) {
    try {
      await this.bus.publish(message);
    } catch (error) {
      this.diagnose({ event: 'voice_device.bus_failed' });
      // the local instance still acts on its own message so a single instance keeps working
      this.onBus(message);
      console.error('[device-hub] bus publish failed', error);
    }
  }

  private onBus(message: DeviceBusMessage) {
    if (message.kind === 'ack') {
      // only the device the command went to can answer it
      const waiter = this.ackWaiters.get(
        `${message.tenantId}:${message.deviceId}:${message.commandId}`,
      );
      if (waiter) waiter({ ok: message.ok, ...(message.reason ? { reason: message.reason } : {}) });
      return;
    }
    const connection = this.connections.get(message.deviceId);
    if (!connection || connection.actor.tenantId !== message.tenantId) return;
    if (message.kind === 'close') {
      if (message.except === connection.connectionId) return;
      if (message.code === DEVICE_CLOSE.REPLACED) {
        // two instances can each believe they hold the newest socket: the database decides
        void this.seen(connection).catch(() => undefined);
        return;
      }
      this.connections.delete(message.deviceId);
      this.reject(
        connection.socket,
        message.code === DEVICE_CLOSE.REVOKED ? 'DEVICE_REVOKED' : 'REPLACED',
        message.code,
      );
      return;
    }
    if (connection.actor.userId !== message.userId) return;
    if (message.message.type === 'attached') connection.attachedLeaseId = message.message.leaseId;
    if (message.message.type === 'detached') connection.attachedLeaseId = null;
    this.send(connection.socket, message.message);
  }

  private waitForAck(
    tenantId: string,
    deviceId: string,
    commandId: string,
    waitMs: number,
  ): Promise<DeviceAck | null> {
    const key = `${tenantId}:${deviceId}:${commandId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.ackWaiters.delete(key);
        resolve(null);
      }, waitMs);
      this.ackWaiters.set(key, (ack) => {
        clearTimeout(timer);
        this.ackWaiters.delete(key);
        resolve(ack);
      });
    });
  }

  private send(socket: WebSocket, message: HubToDevice) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }

  private diagnose(event: VoiceDeviceHubDiagnostic) {
    this.options.diagnostics?.write(event);
  }
}
