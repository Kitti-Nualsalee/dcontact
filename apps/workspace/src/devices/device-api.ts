import { AgentApiError } from '../agent-api-error.js';

/** #1100 (ADR-039): the Agent's external softphones, behind `/api/v1/workspace/agent/voice-devices`. */
export interface VoiceDeviceStatus {
  sip: 'UNREGISTERED' | 'REGISTERING' | 'REGISTERED' | 'FAILED';
  microphone: 'UNKNOWN' | 'READY' | 'DENIED' | 'MISSING';
  call: 'IDLE' | 'RINGING' | 'ACTIVE';
  muted: boolean;
}

export interface VoiceDevice {
  deviceId: string;
  kind: 'desktop' | 'mobile' | 'chrome-extension' | 'simulator';
  label: string;
  appVersion: string;
  online: boolean;
  status: VoiceDeviceStatus | null;
  attached: boolean;
  lastSeenAt: string;
}

export interface VoiceDeviceList {
  devices: VoiceDevice[];
  attachedDeviceId: string | null;
  leaseId: string | null;
  simulatorEnabled: boolean;
  /** how many devices the Agent may have; missing from an older API */
  deviceLimit?: number;
}

export type VoiceDeviceAction = 'accept' | 'reject' | 'hangup' | 'mute' | 'unmute';

export interface VoiceDeviceCommandResult {
  commandId: string;
  outcome: 'APPLIED' | 'REFUSED' | 'NO_ACK' | 'ENDED_BY_SERVER';
  reason?: string;
}

export interface VoiceDeviceApi {
  /** null when the deployment has the Device Hub off (404) */
  list(): Promise<VoiceDeviceList | null>;
  attach(leaseId: string, deviceId: string, expectedDeviceId: string | null): Promise<void>;
  detach(leaseId: string, expectedDeviceId: string): Promise<void>;
  command(
    leaseId: string,
    input: { commandId: string; action: VoiceDeviceAction; interactionId: string },
  ): Promise<VoiceDeviceCommandResult>;
  revoke(deviceId: string): Promise<void>;
}

export const VOICE_DEVICES_PATH = '/api/v1/workspace/agent/voice-devices';

async function failure(response: Response, fallback: string): Promise<AgentApiError> {
  const body = (await response.json().catch(() => ({}))) as { code?: unknown };
  return new AgentApiError(response.status, typeof body.code === 'string' ? body.code : fallback);
}

export function createVoiceDeviceApi(
  send: (path: string, init: RequestInit) => Promise<Response>,
): VoiceDeviceApi {
  const json = (method: string, body: unknown, leaseId?: string): RequestInit => ({
    method,
    cache: 'no-store',
    headers: {
      'content-type': 'application/json',
      ...(leaseId ? { 'x-work-session-lease-id': leaseId } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    async list() {
      const response = await send(VOICE_DEVICES_PATH, { cache: 'no-store' });
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(response, 'VOICE_DEVICES_FAILED');
      return (await response.json()) as VoiceDeviceList;
    },
    async attach(leaseId, deviceId, expectedDeviceId) {
      const response = await send(
        `${VOICE_DEVICES_PATH}/active`,
        json('PUT', { deviceId, expectedDeviceId }, leaseId),
      );
      if (!response.ok) throw await failure(response, 'VOICE_DEVICE_ATTACH_FAILED');
    },
    async detach(leaseId, expectedDeviceId) {
      const response = await send(
        `${VOICE_DEVICES_PATH}/active`,
        json('DELETE', { expectedDeviceId }, leaseId),
      );
      if (!response.ok) throw await failure(response, 'VOICE_DEVICE_ATTACH_FAILED');
    },
    async command(leaseId, input) {
      const response = await send(`${VOICE_DEVICES_PATH}/commands`, json('POST', input, leaseId));
      if (!response.ok) throw await failure(response, 'VOICE_DEVICE_COMMAND_FAILED');
      return (await response.json()) as VoiceDeviceCommandResult;
    },
    async revoke(deviceId) {
      const response = await send(`${VOICE_DEVICES_PATH}/${encodeURIComponent(deviceId)}/revoke`, {
        method: 'POST',
        cache: 'no-store',
      });
      if (!response.ok) throw await failure(response, 'VOICE_DEVICE_REVOKE_FAILED');
    },
  };
}

/** which call buttons the mask offers for the current work and the attached device */
export function deviceCallActions(
  interaction:
    { state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP'; clickToCall?: boolean } | null | undefined,
  device: VoiceDevice | undefined,
): { accept: boolean; reject: boolean; hangup: boolean; mute: boolean } {
  const online = Boolean(device?.online);
  const ringing = interaction?.state === 'ASSIGNED';
  const active = interaction?.state === 'ACTIVE';
  // #1359 a call the Agent dialled is ASSIGNED while their D-Phone rings and then while the customer rings
  const dialling = ringing && Boolean(interaction?.clickToCall);
  // accept and reject are for a D-Phone that rings, not one already connected and waiting for the customer
  const answerable = ringing && !(dialling && device?.status?.call !== 'RINGING');
  return {
    accept: online && answerable,
    reject: online && answerable,
    // the server ends a managed call even when the device is gone
    hangup: Boolean(device) && (active || dialling),
    mute:
      online &&
      Boolean(device?.status) &&
      (active || (dialling && device?.status?.call === 'ACTIVE')),
  };
}

/** no new D-Phone can register until one is revoked */
export function deviceListFull(list: {
  devices: readonly unknown[];
  deviceLimit?: number;
}): boolean {
  return list.deviceLimit !== undefined && list.devices.length >= list.deviceLimit;
}

export type DeviceReadiness = 'NONE' | 'READY' | 'NOT_READY';

/** whether the attached device can carry calls, and the first thing to fix when it cannot */
export function deviceReadiness(device: VoiceDevice | undefined): {
  state: DeviceReadiness;
  reason?: 'OFFLINE' | 'SIP' | 'MICROPHONE';
} {
  if (!device) return { state: 'NONE' };
  if (!device.online || !device.status) return { state: 'NOT_READY', reason: 'OFFLINE' };
  if (device.status.sip !== 'REGISTERED') return { state: 'NOT_READY', reason: 'SIP' };
  if (device.status.microphone !== 'READY') return { state: 'NOT_READY', reason: 'MICROPHONE' };
  return { state: 'READY' };
}
