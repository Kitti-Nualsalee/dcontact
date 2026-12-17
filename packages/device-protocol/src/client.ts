/**
 * D-Phone device client (ADR-039; desktop #1106, Android #1108).
 *
 * Speaks Device protocol v1 with the Device Hub and drives the SIP port. It runs where WebRTC lives (the Electron
 * renderer, React Native) and has no Electron, DOM or React Native dependency, so the contract test runs it in Node.
 *
 * Call state shown here is the device's own (ringing / active). The Router stays the authority on the Interaction.
 */
import {
  DEVICE_CLOSE,
  DEVICE_PROTOCOL_MAJOR,
  DEVICE_PROTOCOL_MINOR,
  parseHubMessage,
  type DeviceCallState,
  type DeviceCapability,
  type DeviceCommandAction,
  type DeviceMicrophoneState,
  type DeviceSipState,
  type DeviceStatus,
  type DeviceToHub,
  type HubToDevice,
  type SipCredentialLease,
} from './protocol.js';

/** #1112: the key of the Phone line in place of a lease id (protocol 1.2) */
const PHONE_LINE = 'phone-line';

/** The subset of the WebSocket API the client needs: browser `WebSocket` and `ws` both fit. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

const OPEN = 1;

export interface SipPort {
  configure(lease: SipCredentialLease): Promise<void>;
  register(): Promise<void>;
  unregister(): Promise<void>;
  accept(): Promise<void>;
  reject(): Promise<void>;
  hangup(): Promise<void>;
  setMuted(muted: boolean): void;
}

export type ConnectionState = 'CONNECTING' | 'ONLINE' | 'RECONNECTING' | 'STOPPED';

/** Why the client stopped and waits for the user; none of these reconnect on their own. */
export type StopReason =
  | 'SIGNED_OUT'
  | 'AUTH'
  | 'FORBIDDEN'
  /** the user already has as many devices as the Hub allows: one must be revoked first */
  | 'DEVICE_LIMIT'
  | 'REVOKED'
  | 'REPLACED'
  | 'UNSUPPORTED';

export interface DeviceSnapshot {
  connection: ConnectionState;
  stopReason?: StopReason;
  deviceId?: string;
  attached: boolean;
  sip: DeviceSipState;
  /** set when SIP is FAILED: a credentials.denied code or SIP_REGISTER_FAILED */
  sipError?: string;
  microphone: DeviceMicrophoneState;
  call: DeviceCallState;
  muted: boolean;
  /** #1112: the Hub gave this device the user's Phone line (the user has `phone.use` and the tenant has Phone) */
  phoneLine?: boolean;
}

export interface DeviceClientOptions {
  hubUrl: string;
  /**
   * resolves the current access token; `undefined` means the user is signed out.
   * It rejects when the token cannot be had right now (offline, identity provider down): the client retries.
   */
  accessToken(options?: { force?: boolean }): Promise<string | undefined>;
  deviceId?: string;
  /** a new id from `welcome`, or `null` when the Hub no longer knows the stored one */
  onDeviceId?(deviceId: string | null): void;
  label: string;
  appVersion: string;
  /** the device kind the Hub records; real devices only (the simulator has its own client) */
  kind?: 'desktop' | 'mobile' | 'chrome-extension';
  /** what the device can do; defaults to `sip` and `mute` */
  capabilities?: DeviceCapability[];
  sip: SipPort;
  microphone(): Promise<DeviceMicrophoneState>;
  openSocket(url: string): SocketLike;
  onChange?(snapshot: DeviceSnapshot): void;
  /** injectable for tests */
  timers?: Timers;
  randomId?: () => string;
  /** reconnect delays in ms; the last one repeats */
  backoffMs?: readonly number[];
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

const DEFAULT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const SIP_RETRY_MS = [5_000, 15_000, 30_000, 60_000] as const;
const CREDENTIALS_TIMEOUT_MS = 10_000;
const CAPABILITIES: DeviceCapability[] = ['sip', 'mute'];

export function closeStopReason(code: number): StopReason | undefined {
  switch (code) {
    case DEVICE_CLOSE.INVALID_AUTH:
      return 'AUTH';
    case DEVICE_CLOSE.FORBIDDEN:
      return 'FORBIDDEN';
    case DEVICE_CLOSE.REVOKED:
      return 'REVOKED';
    case DEVICE_CLOSE.REPLACED:
      return 'REPLACED';
    case DEVICE_CLOSE.UNSUPPORTED:
      return 'UNSUPPORTED';
    default:
      return undefined;
  }
}

export class DeviceClient {
  private socket: SocketLike | undefined;
  private heartbeat: unknown;
  private reconnectTimer: unknown;
  private sipRetryTimer: unknown;
  private attempt = 0;
  private sipAttempt = 0;
  private authRetried = false;
  private running = false;
  private leaseId: string | null = null;
  /** #1112 (protocol 1.2): while not attached to a lease, hold the user's Phone line */
  private phoneLine = false;
  /** undefined until the app says whether it has one */
  private pushToken: string | null | undefined;
  private hubTakesPushToken = false;
  /** the line the SIP port is configured for: a lease id, or PHONE_LINE */
  private sipLeaseId: string | null = null;
  private pendingCredentials: { requestId: string; leaseId: string } | undefined;
  private credentialsTimer: unknown;
  /** SIP needs a new registration but a call is up: register once the call ends, never under it */
  private sipRetryAfterCall = false;
  private lastErrorCode: string | undefined;
  /** serialises SIP work so attach/detach/commands never interleave */
  private sipQueue: Promise<void> = Promise.resolve();
  private readonly acked = new Map<string, { ok: boolean; reason?: string }>();
  private readonly inFlight = new Set<string>();
  private readonly timers: Timers;
  private readonly randomId: () => string;
  private readonly backoff: readonly number[];
  private state: DeviceSnapshot;

  constructor(private readonly options: DeviceClientOptions) {
    this.timers = options.timers ?? defaultTimers;
    this.randomId = options.randomId ?? (() => globalThis.crypto.randomUUID());
    this.backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.state = {
      connection: 'STOPPED',
      stopReason: 'SIGNED_OUT',
      deviceId: options.deviceId,
      attached: false,
      sip: 'UNREGISTERED',
      microphone: 'UNKNOWN',
      call: 'IDLE',
      muted: false,
    };
  }

  snapshot(): DeviceSnapshot {
    return { ...this.state, phoneLine: this.phoneLine };
  }

  /** connects to the Hub; called after sign-in and when the user retries */
  start(): void {
    this.running = true;
    this.attempt = 0;
    this.authRetried = false;
    this.clearReconnect();
    this.update({ connection: 'CONNECTING', stopReason: undefined });
    void this.refreshMicrophone();
    this.open();
  }

  /** disconnects and releases SIP; used on sign-out and app quit */
  async stop(reason: StopReason = 'SIGNED_OUT'): Promise<void> {
    this.running = false;
    this.clearReconnect();
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onclose = null;
      socket.close(1000);
    }
    this.leaseId = null;
    this.phoneLine = false;
    this.clearPendingCredentials();
    // before the wait: a token that arrives meanwhile must not start a device that is being stopped
    this.update({ connection: 'STOPPED', stopReason: reason, attached: false });
    await this.enqueueSip(() => this.releaseSip());
  }

  /**
   * #1112: the device's push token (ADR-039 item 6), or null when it has none. Sent now when online and again
   * after every welcome, to a Hub that speaks 1.3 or later
   */
  setPushToken(token: string | null): void {
    if (token === this.pushToken) return;
    this.pushToken = token;
    this.sendPushToken();
  }

  /** the main process refreshed the token: hand it to the Hub before the old one expires */
  tokenRefreshed(accessToken: string): void {
    // the first frame on a socket must be hello: a refresh before welcome would close it
    if (this.state.connection === 'ONLINE') this.send({ type: 'auth.refresh', accessToken });
    // the sign-in the Hub refused was replaced: come back now instead of waiting for the user or the next retry
    else if (this.state.connection === 'STOPPED' && this.state.stopReason === 'AUTH') this.start();
    else if (this.running && this.reconnectTimer !== undefined) {
      this.clearReconnect();
      this.open();
    }
  }

  async refreshMicrophone(): Promise<void> {
    const microphone = await this.options.microphone().catch(() => 'UNKNOWN' as const);
    if (microphone !== this.state.microphone) {
      this.update({ microphone });
      this.sendStatus();
    }
  }

  // --- SIP events from the SIP port ---

  sipRinging(): void {
    this.update({ call: 'RINGING', muted: false });
    this.sendStatus();
  }

  sipEstablished(): void {
    this.update({ call: 'ACTIVE' });
    this.sendStatus();
  }

  sipEnded(): void {
    this.update({ call: 'IDLE', muted: false });
    this.sendStatus();
    this.registerAfterCall();
  }

  /** the SIP transport dropped: register again while still attached */
  sipLost(): void {
    if (this.sipLeaseId === null) return;
    this.update({ sip: 'FAILED', sipError: 'SIP_TRANSPORT_LOST' });
    this.sendStatus();
    // re-registering tears down the user agent and with it a call that may still recover
    if (this.state.call === 'ACTIVE') {
      this.sipRetryAfterCall = true;
      return;
    }
    // a ringing call cannot be answered or cancelled without signalling: stop ringing instead of ringing forever
    if (this.state.call === 'RINGING') {
      this.update({ call: 'IDLE', muted: false });
      this.sendStatus();
    }
    this.scheduleSipRetry();
  }

  // --- local actions (buttons, tray, hotkeys) ---

  answer(): Promise<{ ok: boolean; reason?: string }> {
    return this.apply('accept');
  }

  decline(): Promise<{ ok: boolean; reason?: string }> {
    return this.apply('reject');
  }

  hangUp(): Promise<{ ok: boolean; reason?: string }> {
    return this.apply('hangup');
  }

  toggleMute(): Promise<{ ok: boolean; reason?: string }> {
    return this.apply(this.state.muted ? 'unmute' : 'mute');
  }

  // --- Hub connection ---

  private open(): void {
    let socket: SocketLike;
    try {
      socket = this.options.openSocket(this.options.hubUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => void this.hello(socket);
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      const message = parseHubMessage(typeof event.data === 'string' ? event.data : undefined);
      // forward compatible within major 1: frames this version does not know are ignored
      if (message) this.receive(message);
    };
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.stopHeartbeat();
      void this.closed(event.code);
    };
  }

  private async hello(socket: SocketLike): Promise<void> {
    this.lastErrorCode = undefined;
    let accessToken: string | undefined;
    try {
      accessToken = await this.options.accessToken();
    } catch {
      // no token right now (offline, identity provider down): close and retry with backoff
      if (this.socket === socket) socket.close(1000);
      return;
    }
    if (this.socket !== socket) return;
    if (!accessToken) {
      await this.stop('SIGNED_OUT');
      return;
    }
    this.send({
      type: 'hello',
      protocol: { major: DEVICE_PROTOCOL_MAJOR, minor: DEVICE_PROTOCOL_MINOR },
      accessToken,
      ...(this.state.deviceId ? { deviceId: this.state.deviceId } : {}),
      kind: this.options.kind ?? 'desktop',
      label: this.options.label,
      appVersion: this.options.appVersion,
      capabilities: this.options.capabilities ?? CAPABILITIES,
    });
  }

  private async closed(code: number): Promise<void> {
    if (!this.running) return;
    const closeReason = closeStopReason(code);
    const reason =
      closeReason === 'FORBIDDEN' && this.lastErrorCode === 'DEVICE_LIMIT'
        ? 'DEVICE_LIMIT'
        : closeReason;
    // an expired access token closes with 4401: one forced refresh is worth a retry before asking the user
    if (reason === 'AUTH' && !this.authRetried) {
      this.authRetried = true;
      const token = await this.options.accessToken({ force: true }).then(
        (value) => value,
        () => 'UNAVAILABLE' as const,
      );
      if (token !== undefined && this.running) {
        this.update({ connection: 'RECONNECTING' });
        this.scheduleReconnect();
        return;
      }
    }
    // #1187: a refused sign-in never cuts a call (ADR-039, ADR-026 item 4); it is asked for once the call is over
    if (reason === 'AUTH' && this.state.call !== 'IDLE') {
      this.update({ connection: 'RECONNECTING' });
      this.scheduleReconnect();
      return;
    }
    // the stored deviceId belongs to another user or was removed: register as a new device
    if (reason === 'FORBIDDEN' && this.lastErrorCode === 'DEVICE_UNKNOWN' && this.state.deviceId) {
      this.update({ deviceId: undefined, connection: 'RECONNECTING' });
      this.options.onDeviceId?.(null);
      this.scheduleReconnect();
      return;
    }
    if (reason) {
      // another connection with this deviceId, or a lost lease: never keep a second SIP registration around
      this.running = false;
      this.leaseId = null;
      this.phoneLine = false;
      await this.enqueueSip(() => this.releaseSip());
      this.update({ connection: 'STOPPED', stopReason: reason, attached: false });
      return;
    }
    this.update({ connection: 'RECONNECTING' });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    const delay = this.backoff[Math.min(this.attempt, this.backoff.length - 1)] ?? 30_000;
    this.attempt += 1;
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.running) this.open();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) this.timers.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private receive(message: HubToDevice): void {
    switch (message.type) {
      case 'welcome':
        this.attempt = 0;
        this.authRetried = false;
        if (message.deviceId !== this.state.deviceId) this.options.onDeviceId?.(message.deviceId);
        // before the update, so the ONLINE snapshot already says whether there is a Phone line
        this.phoneLine = message.phoneLine === true;
        this.update({ connection: 'ONLINE', deviceId: message.deviceId, stopReason: undefined });
        this.startHeartbeat(message.heartbeatIntervalMs);
        this.sendStatus();
        this.hubTakesPushToken = (message.protocol?.minor ?? 0) >= 3;
        this.sendPushToken();
        this.attach(message.attachedLeaseId);
        return;
      case 'attached':
        this.attach(message.leaseId);
        return;
      case 'detached':
        this.attach(null);
        return;
      case 'command':
        void this.command(message.commandId, message.action);
        return;
      case 'credentials': {
        if (message.requestId !== this.pendingCredentials?.requestId) return;
        const line = this.pendingCredentials.leaseId;
        this.clearPendingCredentials();
        this.enqueueSip(() => this.registerSip(message.lease, line));
        return;
      }
      case 'credentials.denied': {
        if (message.requestId !== this.pendingCredentials?.requestId) return;
        const line = this.pendingCredentials.leaseId;
        this.clearPendingCredentials();
        // the line changed (lease ↔ Phone line) and the new one is refused: drop the old registration, never keep
        // ringing on a line the device no longer holds (a call on it is left alone)
        if (this.sipLeaseId !== null && this.sipLeaseId !== line && this.state.call !== 'ACTIVE') {
          this.enqueueSip(async () => {
            if (this.sipLeaseId === null || this.sipLeaseId === this.line()) return;
            this.sipLeaseId = null;
            await this.options.sip.unregister().catch(() => undefined);
          });
        }
        this.update({ sip: 'FAILED', sipError: message.code });
        this.sendStatus();
        this.scheduleSipRetry();
        return;
      }
      case 'offer':
      case 'offer.cancel':
        // reserved for the mobile wake-up; a desktop device holds the socket and gets the SIP INVITE directly
        return;
      case 'error':
        this.lastErrorCode = message.code;
        return;
    }
  }

  /** the line SIP should be registered for: the attached lease, else the Phone line when the Hub offers it */
  private line(): string | null {
    return this.leaseId ?? (this.phoneLine ? PHONE_LINE : null);
  }

  private attach(leaseId: string | null): void {
    this.leaseId = leaseId;
    this.update({ attached: leaseId !== null });
    this.clearSipRetry();
    const line = this.line();
    if (line === null) {
      this.clearPendingCredentials();
      this.enqueueSip(() => this.releaseSip());
      return;
    }
    if (line === this.sipLeaseId && this.state.sip === 'REGISTERED') return;
    // welcome and attached can name the same lease back to back; one request is enough
    if (this.pendingCredentials?.leaseId === line) return;
    this.sipAttempt = 0;
    this.requestCredentials();
  }

  private requestCredentials(): void {
    const line = this.line();
    if (line === null) return;
    // the Hub coming back (or a retry) during a call must not replace the user agent the call runs on
    if (this.state.call === 'ACTIVE') {
      this.sipRetryAfterCall = true;
      return;
    }
    this.clearPendingCredentials();
    const requestId = this.randomId();
    this.pendingCredentials = { requestId, leaseId: line };
    this.update({ sip: 'REGISTERING', sipError: undefined });
    this.sendStatus();
    this.send({ type: 'credentials.request', requestId });
    this.credentialsTimer = this.timers.setTimeout(() => {
      this.credentialsTimer = undefined;
      if (this.pendingCredentials?.requestId !== requestId) return;
      this.pendingCredentials = undefined;
      this.update({ sip: 'FAILED', sipError: 'CREDENTIALS_TIMEOUT' });
      this.sendStatus();
      this.scheduleSipRetry();
    }, CREDENTIALS_TIMEOUT_MS);
  }

  private clearPendingCredentials(): void {
    this.pendingCredentials = undefined;
    if (this.credentialsTimer !== undefined) this.timers.clearTimeout(this.credentialsTimer);
    this.credentialsTimer = undefined;
  }

  private async registerSip(lease: SipCredentialLease, line: string): Promise<void> {
    // the lease, or the Phone line, changed while the credentials were on their way
    if (line !== this.line() || (line !== PHONE_LINE && lease.leaseId !== line)) return;
    // answered while the credentials were on their way
    if (this.state.call === 'ACTIVE') {
      this.sipRetryAfterCall = true;
      this.update({ sip: 'FAILED', sipError: 'CALL_IN_PROGRESS' });
      this.sendStatus();
      return;
    }
    try {
      if (this.sipLeaseId !== null) await this.options.sip.unregister();
      this.sipLeaseId = line;
      await this.options.sip.configure(lease);
      await this.options.sip.register();
      if (this.line() !== line) return;
      this.sipAttempt = 0;
      this.update({ sip: 'REGISTERED', sipError: undefined });
    } catch {
      this.update({ sip: 'FAILED', sipError: 'SIP_REGISTER_FAILED' });
      this.scheduleSipRetry();
    }
    this.sendStatus();
  }

  private async releaseSip(): Promise<void> {
    this.sipRetryAfterCall = false;
    this.clearSipRetry();
    if (this.sipLeaseId === null) {
      this.update({ sip: 'UNREGISTERED', sipError: undefined });
    } else {
      this.sipLeaseId = null;
      await this.options.sip.unregister().catch(() => undefined);
      this.update({ sip: 'UNREGISTERED', sipError: undefined, call: 'IDLE', muted: false });
    }
    this.sendStatus();
  }

  private registerAfterCall(): void {
    // #1187: the Hub refused the sign-in during the call: settle that now, not at the next slow retry
    if (this.running && this.authRetried && this.reconnectTimer !== undefined) {
      this.clearReconnect();
      this.open();
    }
    if (!this.sipRetryAfterCall) return;
    this.sipRetryAfterCall = false;
    this.sipAttempt = 0;
    // offline: the next welcome registers
    if (this.running && this.state.connection === 'ONLINE') this.requestCredentials();
  }

  private scheduleSipRetry(): void {
    if (this.line() === null || !this.running) return;
    this.clearSipRetry();
    const delay = SIP_RETRY_MS[Math.min(this.sipAttempt, SIP_RETRY_MS.length - 1)] ?? 60_000;
    this.sipAttempt += 1;
    this.sipRetryTimer = this.timers.setTimeout(() => {
      this.sipRetryTimer = undefined;
      if (this.state.connection === 'ONLINE') this.requestCredentials();
    }, delay);
  }

  private clearSipRetry(): void {
    if (this.sipRetryTimer !== undefined) this.timers.clearTimeout(this.sipRetryTimer);
    this.sipRetryTimer = undefined;
  }

  private enqueueSip(work: () => Promise<void>): Promise<void> {
    const next = this.sipQueue.then(work, work);
    this.sipQueue = next.catch(() => undefined);
    return next;
  }

  // --- commands ---

  private async command(commandId: string, action: DeviceCommandAction): Promise<void> {
    const previous = this.acked.get(commandId);
    if (previous) {
      // the Hub may redeliver after a reconnect: answer with the first result, never apply twice
      this.send({ type: 'ack', commandId, ...previous });
      return;
    }
    // a redelivery while the first one is still applying gets the one ack that follows
    if (this.inFlight.has(commandId)) return;
    this.inFlight.add(commandId);
    const result = await this.apply(action);
    this.inFlight.delete(commandId);
    this.acked.set(commandId, result);
    if (this.acked.size > 200) this.acked.delete(this.acked.keys().next().value as string);
    this.send({
      type: 'ack',
      commandId,
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  }

  private apply(action: DeviceCommandAction): Promise<{ ok: boolean; reason?: string }> {
    let result: { ok: boolean; reason?: string } = { ok: false, reason: 'NO_CALL' };
    return this.enqueueSip(async () => {
      result = await this.applyNow(action);
    }).then(() => result);
  }

  private async applyNow(action: DeviceCommandAction): Promise<{ ok: boolean; reason?: string }> {
    const { call } = this.state;
    try {
      switch (action) {
        case 'accept':
          if (call !== 'RINGING') return { ok: false, reason: 'NO_RINGING_CALL' };
          if (this.state.microphone === 'DENIED' || this.state.microphone === 'MISSING')
            return { ok: false, reason: 'MICROPHONE_NOT_READY' };
          await this.options.sip.accept();
          this.update({ call: 'ACTIVE' });
          break;
        case 'reject':
          if (call !== 'RINGING') return { ok: false, reason: 'NO_RINGING_CALL' };
          await this.options.sip.reject();
          this.update({ call: 'IDLE', muted: false });
          break;
        case 'hangup':
          if (call === 'IDLE') return { ok: false, reason: 'NO_CALL' };
          await this.options.sip.hangup();
          this.update({ call: 'IDLE', muted: false });
          this.registerAfterCall();
          break;
        case 'mute':
        case 'unmute':
          if (call !== 'ACTIVE') return { ok: false, reason: 'NO_CALL' };
          this.options.sip.setMuted(action === 'mute');
          this.update({ muted: action === 'mute' });
          break;
      }
    } catch {
      return { ok: false, reason: 'SIP_FAILED' };
    }
    this.sendStatus();
    return { ok: true };
  }

  // --- framing ---

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat();
    this.heartbeat = this.timers.setInterval(() => this.send({ type: 'heartbeat' }), intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) this.timers.clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private sendStatus(): void {
    const status: DeviceStatus = {
      sip: this.state.sip,
      microphone: this.state.microphone,
      call: this.state.call,
      muted: this.state.muted,
    };
    if (this.state.connection === 'ONLINE') this.send({ type: 'status', ...status });
  }

  private sendPushToken(): void {
    if (this.pushToken === undefined || !this.hubTakesPushToken) return;
    if (this.state.connection === 'ONLINE')
      this.send({ type: 'push.token', token: this.pushToken });
  }

  private send(message: DeviceToHub): void {
    if (this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(message));
  }

  private update(patch: Partial<DeviceSnapshot>): void {
    const next = { ...this.state, ...patch };
    const changed = (Object.keys(next) as (keyof DeviceSnapshot)[]).some(
      (key) => next[key] !== this.state[key],
    );
    this.state = next;
    if (changed) this.options.onChange?.(this.snapshot());
  }
}
