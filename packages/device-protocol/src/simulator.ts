import WebSocket from 'ws';
import {
  DEVICE_CLOSE,
  DEVICE_PROTOCOL_MAJOR,
  DEVICE_PROTOCOL_MINOR,
  parseHubMessage,
  type DeviceCommandAction,
  type DeviceSipState,
  type DeviceStatus,
  type DeviceToHub,
  type HubToDevice,
  type SipCredentialLease,
} from './protocol.js';

export interface DeviceSimulatorOptions {
  url: string;
  /** called for every hello and refresh so a test can rotate tokens */
  accessToken: () => string | Promise<string>;
  deviceId?: string;
  label?: string;
  appVersion?: string;
  /** what the simulator reports as SIP state: it never registers SIP for real */
  sip?: DeviceSipState;
  /** test-only: refuse commands with this reason code */
  failCommands?: string;
  headers?: Record<string, string>;
  onEvent?: (event: DeviceSimulatorEvent) => void;
}

export type DeviceSimulatorEvent =
  | { type: 'welcome'; deviceId: string; attachedLeaseId: string | null }
  | { type: 'attached'; leaseId: string }
  | { type: 'detached'; reason: string }
  | { type: 'command'; action: DeviceCommandAction; interactionId: string; ok: boolean }
  | { type: 'credentials'; lease: SipCredentialLease }
  | { type: 'credentials.denied'; code: string }
  | { type: 'offer'; interactionId: string }
  | { type: 'error'; code: string }
  | { type: 'closed'; code: number };

/**
 * Device simulator (ADR-039): speaks Device protocol v1 without audio or SIP.
 * It answers commands from its own in-memory call state and never touches Interaction state.
 */
export class DeviceSimulator {
  private socket: WebSocket | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private refresh: NodeJS.Timeout | undefined;
  private readonly status: DeviceStatus;
  private welcomed: (() => void) | undefined;
  deviceId: string | undefined;
  attachedLeaseId: string | null = null;
  closedWith: number | undefined;
  readonly received: HubToDevice[] = [];

  constructor(private readonly options: DeviceSimulatorOptions) {
    this.deviceId = options.deviceId;
    this.status = {
      sip: options.sip ?? 'UNREGISTERED',
      microphone: 'READY',
      call: 'IDLE',
      muted: false,
    };
  }

  current(): DeviceStatus {
    return { ...this.status };
  }

  /** opens the socket and resolves once the Hub sent `welcome` */
  async connect(): Promise<void> {
    const socket = new WebSocket(this.options.url, { headers: this.options.headers });
    this.socket = socket;
    const welcomed = new Promise<void>((resolve, reject) => {
      this.welcomed = resolve;
      socket.once('close', (code) =>
        reject(new Error(`device socket closed before welcome (${code})`)),
      );
      socket.once('error', reject);
    });
    socket.on('open', () => void this.hello());
    socket.on('message', (data) => this.receive(data.toString()));
    socket.on('close', (code) => {
      this.closedWith = code;
      this.stopTimers();
      this.options.onEvent?.({ type: 'closed', code });
    });
    await welcomed;
  }

  async close(): Promise<void> {
    this.stopTimers();
    const socket = this.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
      socket.close(1000);
    });
  }

  /** simulates an incoming SIP invitation */
  ring(): void {
    if (this.status.call !== 'IDLE') return;
    this.status.call = 'RINGING';
    this.sendStatus();
  }

  /** simulates the user answering on the device itself */
  answerLocally(): void {
    if (this.status.call !== 'RINGING') return;
    this.status.call = 'ACTIVE';
    this.sendStatus();
  }

  hangUpLocally(): void {
    if (this.status.call === 'IDLE') return;
    this.status.call = 'IDLE';
    this.status.muted = false;
    this.sendStatus();
  }

  setSip(sip: DeviceSipState): void {
    this.status.sip = sip;
    this.sendStatus();
  }

  requestCredentials(requestId: string): void {
    this.send({ type: 'credentials.request', requestId });
  }

  sendRaw(frame: string): void {
    this.socket?.send(frame);
  }

  private async hello() {
    this.send({
      type: 'hello',
      protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
      accessToken: await this.options.accessToken(),
      ...(this.deviceId ? { deviceId: this.deviceId } : {}),
      kind: 'simulator',
      label: this.options.label ?? 'Device simulator',
      appVersion: this.options.appVersion ?? '1.0.0',
      capabilities: ['mute'],
    });
  }

  private receive(raw: string) {
    const message = parseHubMessage(raw);
    if (!message) return; // forward compatible: ignore frames this version does not know
    this.received.push(message);
    switch (message.type) {
      case 'welcome':
        this.deviceId = message.deviceId;
        this.attachedLeaseId = message.attachedLeaseId;
        this.startTimers(message.heartbeatIntervalMs);
        this.sendStatus();
        this.options.onEvent?.({
          type: 'welcome',
          deviceId: message.deviceId,
          attachedLeaseId: message.attachedLeaseId,
        });
        this.welcomed?.();
        this.welcomed = undefined;
        return;
      case 'attached':
        this.attachedLeaseId = message.leaseId;
        this.options.onEvent?.({ type: 'attached', leaseId: message.leaseId });
        return;
      case 'detached':
        this.attachedLeaseId = null;
        this.status.call = 'IDLE';
        this.sendStatus();
        this.options.onEvent?.({ type: 'detached', reason: message.reason });
        return;
      case 'command':
        return this.command(message.commandId, message.action, message.interactionId);
      case 'credentials':
        this.options.onEvent?.({ type: 'credentials', lease: message.lease });
        return;
      case 'credentials.denied':
        this.options.onEvent?.({ type: 'credentials.denied', code: message.code });
        return;
      case 'offer':
        this.options.onEvent?.({ type: 'offer', interactionId: message.interactionId });
        return;
      case 'offer.cancel':
        if (this.status.call === 'RINGING') this.hangUpLocally();
        return;
      case 'error':
        this.options.onEvent?.({ type: 'error', code: message.code });
        return;
    }
  }

  private command(commandId: string, action: DeviceCommandAction, interactionId: string) {
    let reason: string | undefined = this.options.failCommands;
    if (!reason) {
      if (action === 'accept') {
        if (this.status.call === 'RINGING') this.status.call = 'ACTIVE';
        else reason = 'NO_RINGING_CALL';
      } else if (action === 'reject') {
        if (this.status.call === 'RINGING') this.status.call = 'IDLE';
        else reason = 'NO_RINGING_CALL';
      } else if (action === 'hangup') {
        if (this.status.call !== 'IDLE') this.status.call = 'IDLE';
        else reason = 'NO_CALL';
      } else if (this.status.call === 'ACTIVE') {
        this.status.muted = action === 'mute';
      } else reason = 'NO_CALL';
    }
    this.send({ type: 'ack', commandId, ok: !reason, ...(reason ? { reason } : {}) });
    if (!reason) this.sendStatus();
    this.options.onEvent?.({ type: 'command', action, interactionId, ok: !reason });
  }

  private sendStatus() {
    this.send({ type: 'status', ...this.status });
  }

  private send(message: DeviceToHub) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private startTimers(intervalMs: number) {
    this.stopTimers();
    this.heartbeat = setInterval(() => this.send({ type: 'heartbeat' }), intervalMs);
    // a real device refreshes before expiry; the simulator re-reads the token every few minutes
    this.refresh = setInterval(
      () =>
        void Promise.resolve(this.options.accessToken()).then((accessToken) =>
          this.send({ type: 'auth.refresh', accessToken }),
        ),
      4 * 60_000,
    );
  }

  private stopTimers() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.refresh) clearInterval(this.refresh);
    this.heartbeat = undefined;
    this.refresh = undefined;
  }
}

/** close codes after which a device must stop and wait for the user */
export function isTerminalClose(code: number): boolean {
  return (
    code === DEVICE_CLOSE.INVALID_AUTH ||
    code === DEVICE_CLOSE.FORBIDDEN ||
    code === DEVICE_CLOSE.REVOKED ||
    code === DEVICE_CLOSE.UNSUPPORTED ||
    code === DEVICE_CLOSE.REPLACED
  );
}
