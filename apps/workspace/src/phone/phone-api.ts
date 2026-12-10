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
  constructor(readonly status: number) {
    super(`PHONE_API_${status}`);
  }
}

export function phoneApi(baseUrl: string, accessToken: () => string | undefined) {
  async function request<T>(path: string, init: { method?: string; body?: object } = {}) {
    const token = accessToken();
    if (!token) throw new PhoneApiError(401);
    const response = await fetch(
      new URL(`/api/v1/phone/${path}`, baseUrl || window.location.origin),
      {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      },
    );
    if (!response.ok) throw new PhoneApiError(response.status);
    return (await response.json()) as T;
  }
  return {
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
