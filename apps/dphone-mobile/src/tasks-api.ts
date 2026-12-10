/**
 * The Agent's work list on the phone (#1115 round two): agent callbacks (#1061), preview campaign records (#1086) and
 * the Agent's own finished work (#964). The same endpoints as Workspace; they need only the Agent role, and the
 * Dialer accepts any live work session lease, so the lease this phone holds is enough. Dialing rings the Agent's
 * voice device first (managed callback), which is this phone while it is attached.
 *
 * Every response is checked before use: unknown or broken items are dropped, a broken body is an error.
 */
import { AgentApiError, type AgentApiOptions } from './agent-api';

export interface Callback {
  id: string;
  version: number;
  state: 'SCHEDULED' | 'ORIGINATING';
  /** null when the team may no longer see this customer */
  contactName: string | null;
  number: string | null;
  note: string | null;
  requestedFor: string;
  due: boolean;
  /** moved to the team because the Agent who scheduled it was not online */
  team: boolean;
  mine: boolean;
  attemptCount: number;
}

export type PreviewStatus =
  'READY' | 'HELD' | 'DIALING' | 'CONNECTED' | 'DONE' | 'EXHAUSTED' | 'SUPPRESSED';

export interface PreviewNumber {
  identityId: string;
  /** null when hidden from the team; it keeps its id so it can still be called */
  value: string | null;
  dialable: boolean;
}

export interface PreviewRecord {
  id: string;
  status: PreviewStatus;
  version: number;
  attempts: number;
  lastReasonCode: string | null;
  campaign: { name: string; purpose: string; maxAttempts: number };
  contactName: string | null;
  customerVisible: boolean;
  numbers: PreviewNumber[];
  heldUntil: string | null;
}

export const CALLBACK_NOTE_MAX = 500;

/** what may be scheduled for the work in hand */
export interface CallbackOptions {
  contactName: string | null;
  /** false when the team may not see this customer: no name, and only the number that called in */
  customerVisible: boolean;
  numbers: PreviewNumber[];
  /** the team has a voice queue to call on */
  hasQueue: boolean;
  /** the customer already has an open callback */
  exists: boolean;
}

export type SkipReason = 'NOT_NOW' | 'WRONG_TIME' | 'NEEDS_INFO' | 'OTHER';
export const SKIP_REASONS: readonly SkipReason[] = ['NOT_NOW', 'WRONG_TIME', 'NEEDS_INFO', 'OTHER'];

/** what the server did with a dial: ringing, moved to later, taken out, or waiting for a review */
export type DialResult =
  | { status: 'DIALING' }
  | { status: 'DEFERRED'; reasonCode: string; at: string | null }
  | { status: 'BLOCKED'; reasonCode: string }
  | { status: 'REVIEW'; reasonCode: string };

export interface FinishedWork {
  interactionId: string;
  channel: string;
  endedAt: string | null;
  recordedAt: string;
  disposition: string | null;
}

export interface TodaySummary {
  completed: number;
  byDisposition: { disposition: string | null; count: number }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const STATUSES: readonly PreviewStatus[] = [
  'READY',
  'HELD',
  'DIALING',
  'CONNECTED',
  'DONE',
  'EXHAUSTED',
  'SUPPRESSED',
];

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 200): string | null =>
  typeof value === 'string' ? value.slice(0, max) : null;
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value));
const malformed = (what: string) => new AgentApiError(502, `MALFORMED_${what}`);

function parseCallback(value: unknown): Callback | undefined {
  if (!isObject(value)) return;
  const { id, version, state, requestedFor } = value;
  if (typeof id !== 'string' || !UUID.test(id)) return;
  if (typeof version !== 'number' || !Number.isInteger(version)) return;
  if (state !== 'SCHEDULED' && state !== 'ORIGINATING') return;
  if (!isTime(requestedFor)) return;
  return {
    id,
    version,
    state,
    contactName: text(value.contactName),
    number: text(value.number, 64),
    note: text(value.note, 500),
    requestedFor,
    due: value.due === true,
    team: value.team === true,
    mine: value.mine === true,
    attemptCount: count(value.attemptCount),
  };
}

/** due callbacks first (oldest first), then the rest by time */
export function parseCallbacks(value: unknown): Callback[] {
  if (!isObject(value) || !Array.isArray(value.items)) throw malformed('CALLBACKS');
  return value.items
    .map(parseCallback)
    .filter((item): item is Callback => item !== undefined)
    .sort(
      (left, right) =>
        Number(right.due) - Number(left.due) ||
        Date.parse(left.requestedFor) - Date.parse(right.requestedFor),
    );
}

function parseNumber(value: unknown): PreviewNumber | undefined {
  if (!isObject(value) || typeof value.identityId !== 'string' || !UUID.test(value.identityId))
    return;
  return {
    identityId: value.identityId,
    value: text(value.value, 64),
    dialable: value.dialable === true,
  };
}

/** the record this Agent holds (or just took), or null; `{ record: null }` means there is none */
export function parsePreview(value: unknown): PreviewRecord | null {
  if (!isObject(value) || !('record' in value)) throw malformed('PREVIEW');
  const record = value.record;
  if (record === null) return null;
  if (!isObject(record)) throw malformed('PREVIEW');
  const { id, status, version, campaign } = record;
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    !STATUSES.includes(status as PreviewStatus) ||
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    !isObject(campaign)
  )
    throw malformed('PREVIEW');
  return {
    id,
    status: status as PreviewStatus,
    version,
    attempts: count(record.attempts),
    lastReasonCode: text(record.lastReasonCode, 64),
    campaign: {
      name: text(campaign.name) ?? '',
      purpose: text(campaign.purpose, 32) ?? '',
      maxAttempts: count(campaign.maxAttempts),
    },
    contactName: text(record.contactName),
    customerVisible: record.customerVisible === true,
    numbers: Array.isArray(record.numbers)
      ? record.numbers.map(parseNumber).filter((item): item is PreviewNumber => !!item)
      : [],
    heldUntil: isTime(record.heldUntil) ? record.heldUntil : null,
  };
}

/** why Contact Governance said no, in the words the Agent needs (the same split as Workspace) */
export function blockedKey(reasonCode: string): 'blocked' | 'blockedConsent' | 'blockedIdentity' {
  if (reasonCode.startsWith('CONSENT_')) return 'blockedConsent';
  if (reasonCode.startsWith('IDENTITY_')) return 'blockedIdentity';
  return 'blocked';
}

export function parseDialResult(value: unknown): DialResult {
  if (!isObject(value)) throw malformed('DIAL');
  const reasonCode = typeof value.reasonCode === 'string' ? value.reasonCode.slice(0, 64) : '';
  switch (value.status) {
    case 'DIALING':
      return { status: 'DIALING' };
    case 'DEFERRED': {
      // a callback names the new time `requestedFor`, a preview record `nextAttemptAt`
      const at = isTime(value.requestedFor)
        ? value.requestedFor
        : isTime(value.nextAttemptAt)
          ? value.nextAttemptAt
          : null;
      return { status: 'DEFERRED', reasonCode, at };
    }
    case 'BLOCKED':
      return { status: 'BLOCKED', reasonCode };
    case 'REVIEW':
      return { status: 'REVIEW', reasonCode };
    default:
      throw malformed('DIAL');
  }
}

export function parseCallbackOptions(value: unknown): CallbackOptions {
  if (!isObject(value) || !Array.isArray(value.numbers)) throw malformed('CALLBACK_OPTIONS');
  return {
    contactName: text(value.contactName),
    customerVisible: value.customerVisible === true,
    numbers: value.numbers
      .map(parseNumber)
      .filter((number): number is PreviewNumber => number !== undefined),
    hasQueue: isObject(value.queue),
    exists: typeof value.existingCallbackId === 'string',
  };
}

export function parseHistory(value: unknown): FinishedWork[] {
  if (!isObject(value) || !Array.isArray(value.items)) throw malformed('HISTORY');
  return value.items.flatMap((item): FinishedWork[] => {
    if (!isObject(item) || typeof item.interactionId !== 'string' || !isTime(item.recordedAt))
      return [];
    return [
      {
        interactionId: item.interactionId,
        channel: text(item.channel, 32) ?? 'VOICE',
        endedAt: isTime(item.endedAt) ? item.endedAt : null,
        recordedAt: item.recordedAt,
        disposition:
          typeof item.disposition === 'string' && CODE.test(item.disposition)
            ? item.disposition
            : null,
      },
    ];
  });
}

export function parseSummary(value: unknown): TodaySummary {
  if (!isObject(value) || !Array.isArray(value.byDisposition)) throw malformed('SUMMARY');
  return {
    completed: count(value.completed),
    byDisposition: value.byDisposition.flatMap((row) =>
      isObject(row)
        ? [
            {
              disposition:
                typeof row.disposition === 'string' && CODE.test(row.disposition)
                  ? row.disposition
                  : null,
              count: count(row.count),
            },
          ]
        : [],
    ),
  };
}

/** the dialable numbers of a record; the first is called unless the Agent picks another */
export const dialable = (record: PreviewRecord) =>
  record.numbers.filter((number) => number.dialable);

/** a record in a call takes no commands: it waits for the call and its wrap-up */
export const inCall = (record: PreviewRecord | null) =>
  record?.status === 'DIALING' || record?.status === 'CONNECTED';

/** the message key for a refusal, shared by callbacks and preview records */
export type TaskErrorKey =
  | 'notReady'
  | 'noSession'
  | 'voiceDown'
  | 'notDialable'
  | 'changed'
  | 'gone'
  | 'campaignStopped'
  | 'exists'
  | 'noVoiceQueue'
  | 'externalDisabled'
  | 'numberNotAllowed'
  | 'contactRequired'
  | 'workEnded'
  | 'invalidTime'
  | 'review'
  | ReturnType<typeof blockedKey>
  | 'notAllowed'
  | 'failed';

export function taskErrorKey(error: unknown): TaskErrorKey {
  if (!(error instanceof AgentApiError)) return 'failed';
  switch (error.code) {
    case 'AGENT_NOT_AVAILABLE':
      return 'notReady';
    case 'NO_WORK_SESSION':
      return 'noSession';
    case 'VOICE_NOT_READY':
      return 'voiceDown';
    case 'NUMBER_NOT_DIALABLE':
    case 'NUMBER_NOT_FOUND':
      return 'notDialable';
    case 'VERSION_CONFLICT':
    case 'NOT_HELD':
    case 'CALLBACK_NOT_SCHEDULED':
      return 'changed';
    case 'RECORD_NOT_FOUND':
    case 'CALLBACK_NOT_FOUND':
      return 'gone';
    case 'CALLBACK_EXISTS':
      return 'exists';
    case 'NO_VOICE_QUEUE':
      return 'noVoiceQueue';
    case 'EXTERNAL_DIALING_DISABLED':
      return 'externalDisabled';
    case 'NUMBER_NOT_ALLOWED':
      return 'numberNotAllowed';
    case 'CONTACT_REQUIRED':
      return 'contactRequired';
    case 'WORK_NOT_FOUND':
    case 'WORK_NOT_ACTIVE':
      return 'workEnded';
    case 'INVALID_INPUT':
      return 'invalidTime';
    case 'GOVERNANCE_BLOCKED':
      return blockedKey(error.field ?? '');
    case 'GOVERNANCE_REVIEW':
      return 'review';
    case 'STATUS_NOT_ALLOWED':
      return 'campaignStopped';
    case 'CUSTOMER_NOT_ALLOWED':
    case 'TEAM_REQUIRED':
      return 'notAllowed';
    default:
      return 'failed';
  }
}

export function createTasksApi(options: AgentApiOptions) {
  const base = options.apiUrl.replace(/\/$/, '');
  const call = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await options.authorizedFetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const parsed: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = isObject(parsed) && typeof parsed.code === 'string' ? parsed.code : undefined;
      const field = isObject(parsed) ? (text(parsed.field, 64) ?? undefined) : undefined;
      throw new AgentApiError(response.status, code ?? 'REQUEST_FAILED', field);
    }
    return parsed;
  };
  const callbacks = '/api/v1/workspace/agent/callbacks';
  const preview = '/api/v1/workspace/agent/preview';
  const record = (id: string) => `${preview}/records/${encodeURIComponent(id)}`;

  return {
    async callbacks(): Promise<Callback[]> {
      return parseCallbacks(await call(callbacks));
    },
    async dialCallback(item: Callback, commandId: string): Promise<DialResult> {
      return parseDialResult(
        await call(`${callbacks}/${encodeURIComponent(item.id)}/dial`, {
          commandId,
          expectedVersion: item.version,
        }),
      );
    },
    async callbackOptions(interactionId: string): Promise<CallbackOptions> {
      return parseCallbackOptions(
        await call(`${callbacks}/options?interactionId=${encodeURIComponent(interactionId)}`),
      );
    },
    async scheduleCallback(
      input: { interactionId: string; identityId: string; requestedFor: string; note: string },
      commandId: string,
    ): Promise<void> {
      await call(callbacks, { ...input, note: input.note.trim() || null, commandId });
    },
    async rescheduleCallback(
      item: Callback,
      requestedFor: string,
      commandId: string,
    ): Promise<void> {
      await call(`${callbacks}/${encodeURIComponent(item.id)}/reschedule`, {
        commandId,
        expectedVersion: item.version,
        requestedFor,
      });
    },
    async cancelCallback(item: Callback, commandId: string): Promise<void> {
      await call(`${callbacks}/${encodeURIComponent(item.id)}/cancel`, {
        commandId,
        expectedVersion: item.version,
      });
    },
    async heldRecord(): Promise<PreviewRecord | null> {
      return parsePreview(await call(preview));
    },
    async nextRecord(): Promise<PreviewRecord | null> {
      return parsePreview(await call(`${preview}/next`, {}));
    },
    async dialRecord(item: PreviewRecord, identityId: string): Promise<DialResult> {
      return parseDialResult(
        await call(`${record(item.id)}/dial`, { expectedVersion: item.version, identityId }),
      );
    },
    async skipRecord(item: PreviewRecord, reasonCode: SkipReason): Promise<void> {
      if (!SKIP_REASONS.includes(reasonCode)) throw new AgentApiError(400, 'VALIDATION_FAILED');
      await call(`${record(item.id)}/skip`, { expectedVersion: item.version, reasonCode });
    },
    async releaseRecord(item: PreviewRecord): Promise<void> {
      await call(`${record(item.id)}/release`, { expectedVersion: item.version });
    },
    /** the Agent's latest finished work, newest first */
    async recentWork(limit = 10): Promise<FinishedWork[]> {
      return parseHistory(await call(`/api/v1/workspace/agent/history?limit=${limit}`));
    },
    async today(): Promise<TodaySummary> {
      return parseSummary(await call('/api/v1/workspace/agent/history/summary?period=today'));
    },
  };
}

export type TasksApi = ReturnType<typeof createTasksApi>;
