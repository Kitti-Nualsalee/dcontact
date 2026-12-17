/**
 * #1112 Phone (ADR-040): the Workspace client of `/api/v1/phone`. Numbers travel in request bodies only, never in a URL
 */
export type PhoneCallState =
  | 'device_ringing'
  | 'ringing'
  | 'active'
  | 'completed'
  | 'not_answered'
  | 'busy'
  | 'cancelled'
  | 'failed'
  /** #1112 step 3: a call to the user's Phone number */
  | 'incoming'
  | 'declined'
  | 'missed';

export type PhoneBlockReason =
  | 'INVALID_NUMBER'
  | 'DESTINATION_NOT_ALLOWED'
  | 'DESTINATION_RESTRICTED'
  | 'PHONE_NOT_AVAILABLE'
  | 'PHONE_DEVICE_NOT_AVAILABLE'
  /** customer work or another call holds the user's voice */
  | 'PHONE_BUSY';

export interface PhoneCall {
  callId: string;
  direction: 'outbound' | 'inbound';
  /** E.164 of the other party; null when the caller withheld it */
  number: string | null;
  state: PhoneCallState;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
}

export type PhoneDialResult =
  | { status: 'dialing' | 'failed'; callId: string }
  | { status: 'blocked'; reason: PhoneBlockReason };

export const LIVE_STATES: readonly PhoneCallState[] = [
  'device_ringing',
  'ringing',
  'active',
  'incoming',
];
export const isLive = (call: Pick<PhoneCall, 'state'>) => LIVE_STATES.includes(call.state);

/** a Thai number as people write it (`0812345678`); any other country stays E.164 */
export function displayNumber(e164: string): string {
  return /^\+66[0-9]{8,9}$/.test(e164) ? `0${e164.slice(3)}` : e164;
}

/** what may be typed in the number field: digits, a leading `+` and the separators people paste */
export function acceptsNumberInput(value: string): boolean {
  return value.length <= 32 && /^\+?[0-9 ().-]*$/.test(value);
}

export class PhoneApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`PHONE_API_${status}`);
  }
}

/** the D-Phone in the user's Phone call, as far as the mute button needs it */
export interface PhoneDevice {
  deviceId: string;
  muted: boolean;
}

/** one of the user's own D-Phones, to tell them apart and revoke one */
export interface PhoneDeviceSummary {
  deviceId: string;
  kind: 'desktop' | 'mobile' | 'chrome-extension' | 'simulator';
  label: string;
  online: boolean;
  lastSeenAt: string;
}

export interface PhoneDeviceList {
  devices: PhoneDeviceSummary[];
  deviceLimit: number;
}

export type PhoneDeviceCommandOutcome = 'APPLIED' | 'REFUSED' | 'NO_ACK' | 'ENDED_BY_SERVER';

export function phoneApi(baseUrl: string, accessToken: () => string | undefined) {
  async function send<T>(
    path: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) {
    const token = accessToken();
    if (!token) throw new PhoneApiError(401);
    const response = await fetch(new URL(path, baseUrl || window.location.origin), {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
      throw new PhoneApiError(
        response.status,
        typeof body?.code === 'string' ? body.code : undefined,
      );
    }
    return (await response.json()) as T;
  }
  const request = <T>(path: string, init: { method?: string; body?: object } = {}) =>
    send<T>(`/api/v1/phone/${path}`, init);
  return {
    /**
     * the user's D-Phone in this Phone call (Device Hub, ADR-039), with or without a work session; null when no
     * D-Phone reports the call or the Hub is off (the mute button is then not offered: the D-Phone still mutes)
     */
    async device(callId: string): Promise<PhoneDevice | null> {
      try {
        const { device } = await request<{ device: PhoneDevice | null }>(
          `calls/${encodeURIComponent(callId)}/microphone`,
        );
        return device;
      } catch (error) {
        if (error instanceof PhoneApiError && [403, 404].includes(error.status)) return null;
        throw error;
      }
    },
    /** mutes or unmutes the D-Phone in this Phone call */
    mute: (callId: string, muted: boolean) =>
      request<{ outcome: PhoneDeviceCommandOutcome }>(
        `calls/${encodeURIComponent(callId)}/microphone`,
        { method: 'POST', body: { commandId: crypto.randomUUID(), muted } },
      ),
    /** the user's own D-Phones; null when the Device Hub is off or the API is older */
    async devices(): Promise<PhoneDeviceList | null> {
      try {
        return await request<PhoneDeviceList>('devices');
      } catch (error) {
        if (error instanceof PhoneApiError && [403, 404].includes(error.status)) return null;
        throw error;
      }
    },
    revokeDevice: (deviceId: string) =>
      request<{ revoked: boolean }>(`devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: 'POST',
      }),
    dial: (number: string, clientRequestId: string) =>
      request<PhoneDialResult>('calls', { method: 'POST', body: { number, clientRequestId } }),
    call: (callId: string) => request<PhoneCall>(`calls/${encodeURIComponent(callId)}`),
    /** the user's call not yet over, dialled or incoming */
    current: () => request<{ call: PhoneCall | null }>('calls/current'),
    hangup: (callId: string) =>
      request<PhoneCall>(`calls/${encodeURIComponent(callId)}/hangup`, { method: 'POST' }),
    history: (before?: string) =>
      request<{ calls: PhoneCall[]; next: string | null }>(
        `calls?limit=30${before ? `&before=${encodeURIComponent(before)}` : ''}`,
      ),
  };
}
export type PhoneApi = ReturnType<typeof phoneApi>;
