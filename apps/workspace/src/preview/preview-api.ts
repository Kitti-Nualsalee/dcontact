import type { NumberBlockedReason } from '../callbacks/callback-api.js';
import { AgentApiError } from '../agent-api-error.js';

/** an API refusal with the field the server named */
export class PreviewApiError extends AgentApiError {
  constructor(
    status: number,
    code: string,
    readonly field?: string,
  ) {
    super(status, code);
  }
}

/** #1086: outbound preview dialing — the calls behind `/api/v1/workspace/agent/preview`. */
export type PreviewRecordStatus =
  'READY' | 'HELD' | 'DIALING' | 'CONNECTED' | 'DONE' | 'EXHAUSTED' | 'SUPPRESSED';

export interface PreviewRecord {
  id: string;
  campaignId: string;
  contactId: string;
  status: PreviewRecordStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastReasonCode: string | null;
  lastDisposition: string | null;
  version: number;
  campaign: { id: string; name: string; purpose: string; maxAttempts: number };
  /** null when the campaign's team may not see this customer */
  contactName: string | null;
  /** a number keeps its id when hidden, so it can still be called */
  numbers: {
    identityId: string;
    value: string | null;
    dialable: boolean;
    /** #1129: why the number cannot be dialled; null (or absent from an older API) when it can */
    blockedReason?: NumberBlockedReason | null;
  }[];
  customerVisible: boolean;
  heldUntil: string | null;
  interactionId: string | null;
}

export type SkipReason = 'NOT_NOW' | 'WRONG_TIME' | 'NEEDS_INFO' | 'OTHER';
export const SKIP_REASONS: readonly SkipReason[] = ['NOT_NOW', 'WRONG_TIME', 'NEEDS_INFO', 'OTHER'];

export type PreviewDialResult =
  | { status: 'DIALING'; interactionId: string }
  | { status: 'DEFERRED'; reasonCode: string; nextAttemptAt: string }
  | { status: 'BLOCKED'; reasonCode: string }
  | { status: 'REVIEW'; reasonCode: string };

export interface PreviewApi {
  held(): Promise<{ record: PreviewRecord | null }>;
  next(): Promise<{ record: PreviewRecord | null }>;
  release(recordId: string, input: { expectedVersion: number }): Promise<unknown>;
  skip(
    recordId: string,
    input: { expectedVersion: number; reasonCode: SkipReason },
  ): Promise<unknown>;
  dial(
    recordId: string,
    input: { expectedVersion: number; identityId: string },
  ): Promise<PreviewDialResult>;
}

type Send = (path: string, init: RequestInit) => Promise<Response>;

export function createPreviewApi(send: Send): PreviewApi {
  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await send(`/api/v1/workspace/agent/preview${path}`, {
      ...init,
      cache: 'no-store',
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code =
        body && typeof body === 'object' && 'code' in body && typeof body.code === 'string'
          ? body.code
          : 'REQUEST_FAILED';
      const field =
        body && typeof body === 'object' && 'field' in body && typeof body.field === 'string'
          ? body.field
          : undefined;
      throw new PreviewApiError(response.status, code, field);
    }
    if (!body || typeof body !== 'object') throw new Error('Invalid preview response');
    return body as T;
  }
  const post = <T>(path: string, body: unknown = {}) =>
    call<T>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const record = (id: string) => `/records/${encodeURIComponent(id)}`;
  return {
    held: () => call(''),
    next: () => post('/next'),
    release: (id, input) => post(`${record(id)}/release`, input),
    skip: (id, input) => post(`${record(id)}/skip`, input),
    dial: (id, input) => post(`${record(id)}/dial`, input),
  };
}
