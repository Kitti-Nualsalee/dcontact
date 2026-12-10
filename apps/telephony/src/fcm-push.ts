import { createSign } from 'node:crypto';

/**
 * #1112 (ADR-039 item 6): wakes a D-Phone on Android with a Firebase Cloud Messaging push, through the FCM HTTP v1
 * API and a service account, with no Firebase SDK.
 *
 * The push says only that a Phone call is coming, never who calls. It is a data message: the app's own messaging
 * service rings with a full-screen call notification from its own strings, which a notification message from the
 * server cannot do, and the call itself reaches the app over SIP once it is online.
 */

export interface FcmServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** SENT = FCM took it; UNREGISTERED = the token is dead and should be forgotten; FAILED = try another time */
export type PushResult = 'SENT' | 'UNREGISTERED' | 'FAILED';

export interface PushSender {
  phoneCall(token: string, callId: string): Promise<PushResult>;
  /** the call was answered or ended: a phone still ringing for it stops */
  phoneCallEnded(token: string, callId: string): Promise<PushResult>;
}

/** the data `type` the app's messaging service rings for (see apps/dphone-mobile/plugins/phone-call-ring.js) */
export const PHONE_CALL_PUSH_TYPE = 'phone_call';
export const PHONE_CALL_ENDED_PUSH_TYPE = 'phone_call_end';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** the service account from `DPHONE_FCM_SERVICE_ACCOUNT_B64` (base64 of the JSON key file); undefined = no push */
export function readFcmServiceAccount(
  env: Record<string, string | undefined>,
): FcmServiceAccount | undefined {
  const encoded = env.DPHONE_FCM_SERVICE_ACCOUNT_B64?.trim();
  if (!encoded) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    throw new Error('DPHONE_FCM_SERVICE_ACCOUNT_B64 is not base64 of a JSON key file');
  }
  const account = parsed as Partial<FcmServiceAccount>;
  if (
    typeof account.project_id !== 'string' ||
    typeof account.client_email !== 'string' ||
    typeof account.private_key !== 'string'
  )
    throw new Error(
      'DPHONE_FCM_SERVICE_ACCOUNT_B64 has no project_id, client_email or private_key',
    );
  return {
    project_id: account.project_id,
    client_email: account.client_email,
    private_key: account.private_key,
    ...(typeof account.token_uri === 'string' ? { token_uri: account.token_uri } : {}),
  };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/** the self-signed JWT a service account exchanges for an access token (RFC 7523) */
export function serviceAccountAssertion(account: FcmServiceAccount, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: SCOPE,
      aud: account.token_uri ?? DEFAULT_TOKEN_URI,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${base64url(signer.sign(account.private_key))}`;
}

/** the FCM v1 message for a Phone call: a high-priority, short-lived data message the app rings for */
export function phoneCallMessage(token: string, callId: string) {
  return {
    message: {
      token,
      data: { type: PHONE_CALL_PUSH_TYPE, callId },
      android: {
        // a high-priority data message wakes the app's service even in Doze
        priority: 'HIGH',
        // the end of this call, still queued for an offline phone, replaces it rather than arrive after it
        collapse_key: callId,
        // a call is over long before this: a phone that was off must not ring for it later
        ttl: '30s',
      },
    },
  };
}

export function phoneCallEndedMessage(token: string, callId: string) {
  return {
    message: {
      token,
      data: { type: PHONE_CALL_ENDED_PUSH_TYPE, callId },
      // the phone rings until it hears this: it must not wait behind other messages
      android: { priority: 'HIGH', ttl: '60s', collapse_key: callId },
    },
  };
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class FcmPushSender implements PushSender {
  private accessToken?: { value: string; until: number };

  constructor(
    private readonly account: FcmServiceAccount,
    private readonly fetchFn: Fetch = (url, init) => fetch(url, init),
    private readonly now: () => number = () => Date.now(),
    /** causes only (HTTP status, error code): never the key, the access token or a device token */
    private readonly log: (message: string, detail?: unknown) => void = (message, detail) =>
      console.error(`[telephony] ${message}`, detail),
  ) {}

  phoneCall(token: string, callId: string): Promise<PushResult> {
    return this.send(phoneCallMessage(token, callId));
  }

  phoneCallEnded(token: string, callId: string): Promise<PushResult> {
    return this.send(phoneCallEndedMessage(token, callId));
  }

  private async send(message: unknown): Promise<PushResult> {
    let bearer: string;
    try {
      bearer = await this.bearer();
    } catch (error) {
      this.log('fcm access token failed', {
        cause: error instanceof Error ? error.message : 'unknown',
      });
      return 'FAILED';
    }
    const response = await this.fetchFn(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(3_000),
      },
    ).catch((error: unknown) => {
      this.log('fcm send failed', { cause: error instanceof Error ? error.name : 'unknown' });
      return undefined;
    });
    if (!response) return 'FAILED';
    if (response.ok) return 'SENT';
    if (response.status === 401) this.accessToken = undefined;
    // only a token FCM says it no longer knows is dead; INVALID_ARGUMENT may as well be our own message
    if (response.status === 404) return 'UNREGISTERED';
    const body = (await response.json().catch(() => undefined)) as
      { error?: { status?: string; details?: Array<{ errorCode?: string }> } } | undefined;
    const codes = body?.error?.details?.map((detail) => detail.errorCode) ?? [];
    if (codes.includes('UNREGISTERED')) return 'UNREGISTERED';
    this.log('fcm send refused', {
      status: response.status,
      code: codes[0] ?? body?.error?.status,
    });
    return 'FAILED';
  }

  private async bearer(): Promise<string> {
    const now = this.now();
    if (this.accessToken && this.accessToken.until > now) return this.accessToken.value;
    const response = await this.fetchFn(this.account.token_uri ?? DEFAULT_TOKEN_URI, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: serviceAccountAssertion(this.account, Math.floor(now / 1000)),
      }).toString(),
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`FCM_TOKEN_${response.status}`);
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('FCM_TOKEN_EMPTY');
    // refresh a minute early so a token never expires on the way
    const seconds = Math.max(60, (body.expires_in ?? 3600) - 60);
    this.accessToken = { value: body.access_token, until: now + seconds * 1000 };
    return body.access_token;
  }
}
