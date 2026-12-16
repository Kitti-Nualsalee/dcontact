/**
 * AM3: Console client of `/api/v1/dispositions` (contact results, the sets Agents choose from, and the queue bindings).
 *
 * Tenant and actor come from the bearer token the gateway has verified. The API decides who may write on
 * every request; `canEdit` in the list only says which controls to show.
 */

export type OutcomeKind = 'CUSTOMER_ASSISTED' | 'FOLLOW_UP_REQUIRED';

export interface DispositionView {
  id: string;
  code: string;
  nameTh: string;
  nameEn: string;
  category: string | null;
  outcomeKind: OutcomeKind;
  enabled: boolean;
  updatedAt: string;
}

export interface QueueRef {
  id: string;
  name: string;
}

export interface DispositionSetView {
  id: string;
  name: string;
  isDefault: boolean;
  /** disposition ids in the order an Agent sees them */
  items: string[];
  updatedAt: string;
  /** queues bound to this set explicitly; the default set also serves every unbound queue */
  queues: QueueRef[];
}

export interface QueueBindingView {
  queueId: string;
  queueName: string;
  /** `null` = the tenant default set */
  setId: string | null;
  required: boolean;
  defaultDispositionId: string | null;
  /** AM2.2: seconds after a call ended when it is closed, `null` = no limit; absent from an older API */
  wrapupLimitSec?: number | null;
  noteTemplate?: string | null;
  /** `null` = never saved */
  updatedAt: string | null;
}

export interface DispositionsList {
  canEdit: boolean;
  limits: { dispositions: number; sets: number; itemsPerSet: number };
  dispositions: DispositionView[];
  sets: DispositionSetView[];
  queues: QueueBindingView[];
}

export interface DispositionInput {
  nameTh: string;
  nameEn: string;
  category: string | null;
  outcomeKind: OutcomeKind;
}

export interface DispositionCreateInput extends DispositionInput {
  code: string;
}

export interface DispositionUpdateInput extends DispositionInput {
  enabled: boolean;
}

export interface SetInput {
  name: string;
  items: string[];
}

export interface QueueBindingInput {
  setId: string | null;
  required: boolean;
  defaultDispositionId: string | null;
  /** AM2.2: absent = what is stored stays */
  wrapupLimitSec?: number | null;
  noteTemplate?: string | null;
}

export class DispositionsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly field?: string,
    readonly queues?: QueueRef[],
    readonly sets?: QueueRef[],
  ) {
    super(code ?? `dispositions API failed with HTTP ${status}`);
    this.name = 'DispositionsApiError';
  }
}

export interface DispositionsApi {
  list(): Promise<DispositionsList>;
  createDisposition(input: DispositionCreateInput): Promise<DispositionView>;
  saveDisposition(
    disposition: DispositionView,
    input: DispositionUpdateInput,
  ): Promise<DispositionView>;
  createSet(input: SetInput): Promise<DispositionSetView>;
  saveSet(set: DispositionSetView, input: SetInput): Promise<DispositionSetView>;
  removeSet(set: DispositionSetView): Promise<void>;
  makeDefault(set: DispositionSetView): Promise<DispositionSetView>;
  saveQueue(binding: QueueBindingView, input: QueueBindingInput): Promise<QueueBindingView>;
}

const BASE = '/api/v1/dispositions';

export function createDispositionsApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): DispositionsApi {
  const request = input.fetch ?? globalThis.fetch;
  const call = async <T>(
    path: string,
    init: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {},
  ): Promise<T> => {
    const token = input.accessToken();
    if (!token) throw new DispositionsApiError(401, 'AUTHORIZATION_CONTEXT_UNAVAILABLE');
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await request(`${input.baseUrl.replace(/\/$/, '')}${BASE}${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      throw new DispositionsApiError(0, 'NETWORK');
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => undefined)) as
        { code?: string; field?: string; queues?: QueueRef[]; sets?: QueueRef[] } | undefined;
      throw new DispositionsApiError(
        response.status,
        payload?.code,
        payload?.field,
        payload?.queues,
        payload?.sets,
      );
    }
    return (await response.json().catch(() => undefined)) as T;
  };
  const id = (value: string) => `/${encodeURIComponent(value)}`;
  return {
    list: () => call<DispositionsList>(''),
    createDisposition: (body) => call<DispositionView>('', { method: 'POST', body }),
    saveDisposition: (disposition, body) =>
      call<DispositionView>(id(disposition.id), {
        method: 'PUT',
        body: { ...body, expectedUpdatedAt: disposition.updatedAt },
      }),
    createSet: (body) => call<DispositionSetView>('/sets', { method: 'POST', body }),
    saveSet: (set, body) =>
      call<DispositionSetView>(`/sets${id(set.id)}`, {
        method: 'PUT',
        body: { ...body, expectedUpdatedAt: set.updatedAt },
      }),
    removeSet: async (set) => {
      await call(`/sets${id(set.id)}`, { method: 'DELETE' });
    },
    makeDefault: (set) =>
      call<DispositionSetView>(`/sets${id(set.id)}/default`, { method: 'POST' }),
    saveQueue: (binding, body) =>
      call<QueueBindingView>(`/queues${id(binding.queueId)}`, {
        method: 'PUT',
        body: { ...body, expectedUpdatedAt: binding.updatedAt },
      }),
  };
}
