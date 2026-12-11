/**
 * D-Phone Device protocol v1 (ADR-039, #1100).
 *
 * JSON text frames over one WSS connection between an external softphone ("device") and the Device Hub.
 * The device holds the audio; the Hub relays commands from Softphone control and reports device state back.
 * Call state is never decided here: the Router confirms every Interaction change.
 */

export const DEVICE_PROTOCOL_MAJOR = 1;
/**
 * 1.1 (#1113): the `dtmf-info` capability
 * 1.2 (#1112): `welcome.phoneLine` — while not attached to a lease the device asks for credentials anyway and
 *   registers the user's Phone line (ADR-040 option B); a 1.1 device ignores the field and stays unregistered
 * 1.3 (#1112): `push.token` — a mobile device hands its push token to the Hub so a call can wake it while it is
 *   in the background (ADR-039 item 6); a device sends it only to a Hub that said 1.3 or later in `welcome`
 */
export const DEVICE_PROTOCOL_MINOR = 3;
/** a push token is opaque; FCM tokens are about 160 characters */
export const DEVICE_PUSH_TOKEN_MAX = 4096;
const PUSH_TOKEN = /^[A-Za-z0-9:_\-]+$/;
export const DEVICE_SOCKET_PATH = '/api/v1/voice-devices/socket';

/** A device that sends nothing for this long is treated as lost (the Hub closes with HEARTBEAT_TIMEOUT). */
export const DEVICE_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEVICE_HEARTBEAT_TIMEOUT_MS = 45_000;
/** The first frame must arrive within this time after the socket opens. */
export const DEVICE_HELLO_TIMEOUT_MS = 10_000;
export const DEVICE_MAX_FRAME_BYTES = 16 * 1024;

export const DEVICE_KINDS = ['desktop', 'mobile', 'chrome-extension', 'simulator'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export const DEVICE_SIP_STATES = ['UNREGISTERED', 'REGISTERING', 'REGISTERED', 'FAILED'] as const;
export type DeviceSipState = (typeof DEVICE_SIP_STATES)[number];

export const DEVICE_MICROPHONE_STATES = ['UNKNOWN', 'READY', 'DENIED', 'MISSING'] as const;
export type DeviceMicrophoneState = (typeof DEVICE_MICROPHONE_STATES)[number];

export const DEVICE_CALL_STATES = ['IDLE', 'RINGING', 'ACTIVE'] as const;
export type DeviceCallState = (typeof DEVICE_CALL_STATES)[number];

/** Commands the Hub sends to the device. Hangup of a managed call is done by the server and is not sent. */
export const DEVICE_COMMAND_ACTIONS = ['accept', 'reject', 'hangup', 'mute', 'unmute'] as const;
export type DeviceCommandAction = (typeof DEVICE_COMMAND_ACTIONS)[number];

/**
 * `dtmf-info` (#1113): the device sends keypad tones as SIP INFO only (no RTP DTMF sender, e.g. react-native-webrtc),
 * so the call leg to it must be created with INFO DTMF
 */
export const DEVICE_CAPABILITIES = ['sip', 'mute', 'audio-devices', 'push', 'dtmf-info'] as const;
export type DeviceCapability = (typeof DEVICE_CAPABILITIES)[number];

/** WebSocket close codes the Hub uses. A device must not reconnect after INVALID_AUTH, FORBIDDEN, UNSUPPORTED or REVOKED without user action. */
export const DEVICE_CLOSE = {
  INVALID_MESSAGE: 4400,
  INVALID_AUTH: 4401,
  FORBIDDEN: 4403,
  HEARTBEAT_TIMEOUT: 4408,
  REPLACED: 4409,
  REVOKED: 4410,
  UNSUPPORTED: 4426,
} as const;

export interface DeviceStatus {
  sip: DeviceSipState;
  microphone: DeviceMicrophoneState;
  call: DeviceCallState;
  muted: boolean;
}

export interface SipCredentialLease {
  leaseId: string;
  extension: string;
  authorizationUsername: string;
  authorizationPassword: string;
  sipDomain: string;
  wssUrl: string;
  telephonyNodeId: string;
  iceServers: { urls: string[]; username?: string; credential?: string }[];
  expiresAt: string;
}

export type DeviceToHub =
  | {
      type: 'hello';
      protocol: { major: number; minor: number };
      accessToken: string;
      /** omitted on the first connection: the Hub assigns one in `welcome` and the device keeps it */
      deviceId?: string;
      kind: DeviceKind;
      label: string;
      appVersion: string;
      capabilities: DeviceCapability[];
    }
  | { type: 'auth.refresh'; accessToken: string }
  | ({ type: 'status' } & DeviceStatus)
  | { type: 'heartbeat' }
  | { type: 'ack'; commandId: string; ok: boolean; reason?: string }
  | { type: 'credentials.request'; requestId: string }
  /** #1112 (1.3): the device's FCM token, or null when it has none any more (notifications turned off) */
  | { type: 'push.token'; token: string | null };

export type HubToDevice =
  | {
      type: 'welcome';
      protocol: { major: number; minor: number };
      deviceId: string;
      heartbeatIntervalMs: number;
      attachedLeaseId: string | null;
      /** #1112 (1.2): the device holds the user's Phone line while it is not attached to a lease */
      phoneLine?: boolean;
    }
  | { type: 'attached'; leaseId: string }
  | { type: 'detached'; reason: 'released' | 'switched' | 'lease_closed' | 'revoked' }
  | { type: 'command'; commandId: string; action: DeviceCommandAction; interactionId: string }
  | { type: 'credentials'; requestId: string; lease: SipCredentialLease }
  | { type: 'credentials.denied'; requestId: string; code: string }
  | { type: 'offer'; interactionId: string; queueName: string | null; expiresAt: string }
  | { type: 'offer.cancel'; interactionId: string }
  | { type: 'error'; code: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}
function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function decode(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length > DEVICE_MAX_FRAME_BYTES) return;
  try {
    const value: unknown = JSON.parse(raw);
    return record(value) ? value : undefined;
  } catch {
    return;
  }
}

function protocolVersion(value: unknown): { major: number; minor: number } | undefined {
  if (!record(value) || !keys(value, ['major', 'minor'])) return;
  const { major, minor } = value;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return;
  if ((major as number) < 0 || (minor as number) < 0) return;
  return { major: major as number, minor: minor as number };
}

export function parseDeviceStatus(value: Record<string, unknown>): DeviceStatus | undefined {
  const { sip, microphone, call, muted } = value;
  if (
    !oneOf(DEVICE_SIP_STATES, sip) ||
    !oneOf(DEVICE_MICROPHONE_STATES, microphone) ||
    !oneOf(DEVICE_CALL_STATES, call) ||
    typeof muted !== 'boolean'
  )
    return;
  return { sip, microphone, call, muted };
}

/** Parses one frame a device sent. Unknown fields or values reject the whole frame. */
export function parseDeviceMessage(raw: unknown): DeviceToHub | undefined {
  const value = decode(raw);
  if (!value) return;
  switch (value.type) {
    case 'hello': {
      if (
        !keys(value, [
          'type',
          'protocol',
          'accessToken',
          'deviceId',
          'kind',
          'label',
          'appVersion',
          'capabilities',
        ])
      )
        return;
      const protocol = protocolVersion(value.protocol);
      const { accessToken, deviceId, kind, label, appVersion, capabilities } = value;
      if (
        !protocol ||
        !text(accessToken, 8192) ||
        (deviceId !== undefined && !uuid(deviceId)) ||
        !oneOf(DEVICE_KINDS, kind) ||
        !text(label, 80) ||
        !text(appVersion, 32) ||
        !/^[0-9A-Za-z.+-]+$/.test(appVersion) ||
        !Array.isArray(capabilities) ||
        capabilities.length > 16 ||
        !capabilities.every((item) => text(item, 32))
      )
        return;
      // 1.1: capabilities this Hub does not know are ignored, so a newer device still connects (minor stays additive)
      const known = [...new Set(capabilities)].filter((item): item is DeviceCapability =>
        oneOf(DEVICE_CAPABILITIES, item),
      );
      return {
        type: 'hello',
        protocol,
        accessToken,
        ...(deviceId === undefined ? {} : { deviceId: deviceId.toLowerCase() }),
        kind,
        label,
        appVersion,
        capabilities: known,
      };
    }
    case 'auth.refresh':
      if (!keys(value, ['type', 'accessToken']) || !text(value.accessToken, 8192)) return;
      return { type: 'auth.refresh', accessToken: value.accessToken };
    case 'status': {
      if (!keys(value, ['type', 'sip', 'microphone', 'call', 'muted'])) return;
      const status = parseDeviceStatus(value);
      return status ? { type: 'status', ...status } : undefined;
    }
    case 'heartbeat':
      return keys(value, ['type']) ? { type: 'heartbeat' } : undefined;
    case 'ack': {
      if (!keys(value, ['type', 'commandId', 'ok', 'reason'])) return;
      const { commandId, ok, reason } = value;
      if (!uuid(commandId) || typeof ok !== 'boolean') return;
      if (reason !== undefined && (!text(reason, 64) || !/^[A-Z][A-Z0-9_]*$/.test(reason))) return;
      return {
        type: 'ack',
        commandId: commandId.toLowerCase(),
        ok,
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case 'credentials.request':
      if (!keys(value, ['type', 'requestId']) || !uuid(value.requestId)) return;
      return { type: 'credentials.request', requestId: value.requestId.toLowerCase() };
    case 'push.token': {
      if (!keys(value, ['type', 'token']) || !('token' in value)) return;
      const { token } = value;
      if (token === null) return { type: 'push.token', token: null };
      if (!text(token, DEVICE_PUSH_TOKEN_MAX) || !PUSH_TOKEN.test(token)) return;
      return { type: 'push.token', token };
    }
    default:
      return;
  }
}

function sipLease(value: unknown): SipCredentialLease | undefined {
  if (!record(value)) return;
  const {
    leaseId,
    extension,
    authorizationUsername,
    authorizationPassword,
    sipDomain,
    wssUrl,
    telephonyNodeId,
    iceServers,
    expiresAt,
  } = value;
  if (
    !uuid(leaseId) ||
    !text(extension, 64) ||
    !text(authorizationUsername, 256) ||
    !text(authorizationPassword, 1024) ||
    !text(sipDomain, 253) ||
    !text(wssUrl, 2048) ||
    !text(telephonyNodeId, 128) ||
    !text(expiresAt, 64) ||
    !Array.isArray(iceServers)
  )
    return;
  const servers: SipCredentialLease['iceServers'] = [];
  for (const server of iceServers) {
    if (!record(server) || !Array.isArray(server.urls)) return;
    if (!server.urls.every((url) => text(url, 2048))) return;
    if (server.username !== undefined && !text(server.username, 1024)) return;
    if (server.credential !== undefined && !text(server.credential, 1024)) return;
    servers.push({
      urls: server.urls as string[],
      ...(server.username === undefined ? {} : { username: server.username as string }),
      ...(server.credential === undefined ? {} : { credential: server.credential as string }),
    });
  }
  return {
    leaseId,
    extension,
    authorizationUsername,
    authorizationPassword,
    sipDomain,
    wssUrl,
    telephonyNodeId,
    iceServers: servers,
    expiresAt,
  };
}

/** Parses one frame the Hub sent. Devices use it; unknown frames are ignored by the caller (forward compatible within major 1). */
export function parseHubMessage(raw: unknown): HubToDevice | undefined {
  const value = decode(raw);
  if (!value) return;
  switch (value.type) {
    case 'welcome': {
      const protocol = protocolVersion(value.protocol);
      const { deviceId, heartbeatIntervalMs, attachedLeaseId, phoneLine } = value;
      if (
        !protocol ||
        !uuid(deviceId) ||
        !Number.isSafeInteger(heartbeatIntervalMs) ||
        (heartbeatIntervalMs as number) < 1000 ||
        (attachedLeaseId !== null && !uuid(attachedLeaseId)) ||
        (phoneLine !== undefined && typeof phoneLine !== 'boolean')
      )
        return;
      return {
        type: 'welcome',
        protocol,
        deviceId,
        heartbeatIntervalMs: heartbeatIntervalMs as number,
        attachedLeaseId: attachedLeaseId as string | null,
        ...(phoneLine === true ? { phoneLine: true } : {}),
      };
    }
    case 'attached':
      return uuid(value.leaseId) ? { type: 'attached', leaseId: value.leaseId } : undefined;
    case 'detached':
      return oneOf(['released', 'switched', 'lease_closed', 'revoked'] as const, value.reason)
        ? { type: 'detached', reason: value.reason }
        : undefined;
    case 'command':
      return uuid(value.commandId) &&
        oneOf(DEVICE_COMMAND_ACTIONS, value.action) &&
        uuid(value.interactionId)
        ? {
            type: 'command',
            commandId: value.commandId,
            action: value.action,
            interactionId: value.interactionId,
          }
        : undefined;
    case 'credentials': {
      const lease = sipLease(value.lease);
      return uuid(value.requestId) && lease
        ? { type: 'credentials', requestId: value.requestId, lease }
        : undefined;
    }
    case 'credentials.denied':
      return uuid(value.requestId) && text(value.code, 64)
        ? { type: 'credentials.denied', requestId: value.requestId, code: value.code }
        : undefined;
    case 'offer':
      return uuid(value.interactionId) &&
        (value.queueName === null || text(value.queueName, 200)) &&
        text(value.expiresAt, 64)
        ? {
            type: 'offer',
            interactionId: value.interactionId,
            queueName: value.queueName as string | null,
            expiresAt: value.expiresAt,
          }
        : undefined;
    case 'offer.cancel':
      return uuid(value.interactionId)
        ? { type: 'offer.cancel', interactionId: value.interactionId }
        : undefined;
    case 'error':
      return text(value.code, 64) ? { type: 'error', code: value.code } : undefined;
    default:
      return;
  }
}

/** The Hub accepts the same major version only; a newer minor is accepted and treated as this minor. */
export function isSupportedProtocol(version: { major: number; minor: number }): boolean {
  return version.major === DEVICE_PROTOCOL_MAJOR;
}
