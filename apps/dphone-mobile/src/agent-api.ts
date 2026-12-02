/**
 * The Agent endpoints the phone uses when it holds the work session itself (#1115, ADR-039 §5). Same API as
 * Workspace: the token of the `dphone-mobile` client carries the Agent role, and every call that changes work names
 * the lease in `x-work-session-lease-id`. Responses are checked before use; anything else is an error.
 */
export type AgentState = 'OFFLINE' | 'AVAILABLE' | 'RESERVED' | 'BUSY' | 'ACW' | 'BREAK';
export type InteractionState = 'ASSIGNED' | 'ACTIVE' | 'WRAPUP';

export interface AgentSnapshot {
  state: AgentState;
  reasonCode: string | null;
  /** the voice call this Agent has in hand, if any */
  interaction: { id: string; state: InteractionState; caller: string | null } | null;
  /** the deployment takes the wrap-up with a note (`wrapup-v1`); otherwise wrap up in Workspace */
  wrapupV1: boolean;
}

export interface NotReadyReason {
  code: string;
  labelTh: string;
  labelEn: string;
}

export type Disposition = 'CUSTOMER_ASSISTED' | 'FOLLOW_UP_REQUIRED';
export const DISPOSITIONS: readonly Disposition[] = ['CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED'];
export const NOTE_MAX = 2000;

export class AgentApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const STATES: readonly AgentState[] = ['OFFLINE', 'AVAILABLE', 'RESERVED', 'BUSY', 'ACW', 'BREAK'];
const INTERACTION_STATES: readonly InteractionState[] = ['ASSIGNED', 'ACTIVE', 'WRAPUP'];
const CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

export function parseSnapshot(value: unknown): AgentSnapshot {
  const body = (value ?? {}) as {
    agent?: { state?: unknown; reasonCode?: unknown };
    interaction?: { id?: unknown; state?: unknown; caller?: unknown } | null;
    capabilities?: { voiceWrapupV1?: unknown };
  };
  const state = body.agent?.state;
  if (!STATES.includes(state as AgentState)) throw new AgentApiError(502, 'MALFORMED_SNAPSHOT');
  const raw = body.interaction;
  const interaction =
    raw && typeof raw.id === 'string' && INTERACTION_STATES.includes(raw.state as InteractionState)
      ? {
          id: raw.id,
          state: raw.state as InteractionState,
          caller: typeof raw.caller === 'string' ? raw.caller.slice(0, 64) : null,
        }
      : null;
  return {
    state: state as AgentState,
    reasonCode: typeof body.agent?.reasonCode === 'string' ? body.agent.reasonCode : null,
    interaction,
    wrapupV1: typeof body.capabilities?.voiceWrapupV1 === 'number',
  };
}

export function parseReasons(value: unknown): NotReadyReason[] {
  const reasons = (value as { reasons?: unknown } | undefined)?.reasons;
  if (!Array.isArray(reasons)) throw new AgentApiError(502, 'MALFORMED_REASONS');
  return reasons
    .filter(
      (item): item is NotReadyReason =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.code === 'string' &&
        CODE.test(item.code) &&
        typeof item.labelTh === 'string' &&
        typeof item.labelEn === 'string',
    )
    .map(({ code, labelTh, labelEn }) => ({ code, labelTh, labelEn }));
}

/** the note the server accepts: 1–2000 characters after trimming */
export function wrapupNote(note: string): string | undefined {
  const trimmed = note.trim();
  return trimmed.length >= 1 && Array.from(trimmed).length <= NOTE_MAX ? trimmed : undefined;
}

export interface AgentApiOptions {
  apiUrl: string;
  /** a fetch that adds the current access token */
  authorizedFetch(url: string, init: RequestInit): Promise<Response>;
}

export function createAgentApi(options: AgentApiOptions) {
  const base = options.apiUrl.replace(/\/$/, '');
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const response = await options.authorizedFetch(`${base}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...(init.headers as Record<string, string>) },
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = (body as { code?: unknown } | undefined)?.code;
      throw new AgentApiError(response.status, typeof code === 'string' ? code : 'REQUEST_FAILED');
    }
    return body;
  };
  const json = (method: string, leaseId: string | undefined, body: unknown): RequestInit => ({
    method,
    headers: {
      'content-type': 'application/json',
      ...(leaseId ? { 'x-work-session-lease-id': leaseId } : {}),
    },
    body: JSON.stringify(body),
  });

  return {
    async snapshot(): Promise<AgentSnapshot> {
      return parseSnapshot(await call('/api/v1/workspace/agent/snapshot'));
    },
    async notReadyReasons(): Promise<NotReadyReason[]> {
      return parseReasons(await call('/api/v1/workspace/agent/not-ready-reasons'));
    },
    /** AVAILABLE, Not Ready with a reason of the tenant, or OFFLINE */
    async setState(
      leaseId: string,
      next: { state: 'AVAILABLE' } | { state: 'OFFLINE' } | { state: 'BREAK'; reasonCode: string },
    ): Promise<void> {
      if (next.state === 'BREAK' && !CODE.test(next.reasonCode))
        throw new AgentApiError(400, 'VALIDATION_FAILED');
      await call('/api/v1/workspace/agent/availability', json('POST', leaseId, next));
    },
    /** makes this phone the voice device of the lease it holds */
    async attachDevice(leaseId: string, deviceId: string): Promise<void> {
      await call(
        '/api/v1/workspace/agent/voice-devices/active',
        json('PUT', leaseId, { deviceId, expectedDeviceId: null }),
      );
    },
    async wrapup(input: {
      interactionId: string;
      disposition: Disposition;
      note: string;
      commandId: string;
    }): Promise<void> {
      const note = wrapupNote(input.note);
      if (!note || !DISPOSITIONS.includes(input.disposition))
        throw new AgentApiError(400, 'VALIDATION_FAILED');
      await call(
        `/api/v1/workspace/agent/interactions/${encodeURIComponent(input.interactionId)}/wrapup-v1`,
        json('POST', undefined, {
          disposition: input.disposition,
          note,
          commandId: input.commandId,
        }),
      );
    },
  };
}

export type AgentApi = ReturnType<typeof createAgentApi>;
