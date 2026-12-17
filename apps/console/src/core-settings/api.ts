export interface Organization {
  id: string;
  displayName: string;
  defaults: null | { locale: string; timeZone: string; initializationSource: string };
  revision: string;
}
export interface CoreCapabilities {
  organization: { read: boolean; write: boolean };
  teams?: { read: boolean; create: boolean; rename: boolean; deactivate: boolean };
  notReadyReasons?: { read: boolean; write: boolean };
}
export interface CoreReceipt<T = Organization> {
  command: {
    id: string;
    action: string | null;
    resourceId: string | null;
    outcome: 'APPLIED' | 'NO_OP' | 'REJECTED' | 'NOT_APPLIED';
    committedRevision: string | null;
    resourceSnapshot: T | null;
    error: null | {
      code: string;
      fieldErrors?: Record<string, string>;
      blockers?: { kind: string; count: number }[];
    };
  };
}
export type CommandLookup = CoreReceipt | { state: 'PENDING' | 'ADMITTED'; commandId: string };
export interface OrganizationPatch {
  displayName?: string;
  defaults?: { locale: string; timeZone: string };
}
export interface CoreApi {
  capabilities(): Promise<CoreCapabilities>;
  organization(): Promise<Organization>;
  save(body: {
    commandId: string;
    expectedRevision: string;
    patch: OrganizationPatch;
  }): Promise<CoreReceipt>;
  command(id: string): Promise<CommandLookup>;
  reconcile(id: string): Promise<CommandLookup>;
}
export class CoreApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly receipt?: CoreReceipt,
    readonly fieldErrors?: Record<string, string>,
  ) {
    super(code);
  }
}
export function createCoreApi(options: {
  baseUrl: string;
  accessToken: () => string | undefined;
}): CoreApi & {
  teams: CoreTeamsApi;
  notReadyReasons: CoreNotReadyReasonsApi;
  agentPolicy: AgentPolicyApi;
} {
  const request = (path: string, method?: string, body?: unknown) =>
    send(`core-settings/${path}`, method, body);
  async function send(path: string, method = 'GET', body?: unknown) {
    const token = options.accessToken();
    if (!token) throw new CoreApiError(401, 'CORE_ACCESS_DENIED');
    const res = await fetch(`${options.baseUrl.replace(/\/$/, '')}/api/v1/tenant/${path}`, {
      method,
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    if (!res.ok)
      throw new CoreApiError(
        res.status,
        data.error?.code ?? 'REQUEST_FAILED',
        data.command ? data : undefined,
        data.error?.fieldErrors,
      );
    return data;
  }
  return {
    agentPolicy: {
      read: () => send('agent-policy'),
      save: (body) => send('agent-policy', 'PUT', body),
    },
    notReadyReasons: {
      read: async () => (await request('not-ready-reasons')).notReadyReasons,
      save: (body) => request('not-ready-reasons', 'PUT', body),
    },
    teams: {
      list: (cursor) =>
        request(`teams?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
      read: async (id) => (await request(`teams/${encodeURIComponent(id)}`)).team,
      create: (body) => request('teams', 'POST', body),
      rename: (id, body) => request(`teams/${encodeURIComponent(id)}`, 'PATCH', body),
      deactivate: (id, body) => request(`teams/${encodeURIComponent(id)}/deactivate`, 'POST', body),
      command: (id) => request(`commands/${encodeURIComponent(id)}`),
      reconcile: (id) => request(`commands/${encodeURIComponent(id)}/reconcile`, 'POST', {}),
    },
    capabilities: () => request('capabilities'),
    organization: async () => (await request('organization')).organization,
    save: (body) => request('organization', 'PATCH', body),
    command: (id) => request(`commands/${encodeURIComponent(id)}`),
    reconcile: (id) => request(`commands/${encodeURIComponent(id)}/reconcile`, 'POST', {}),
  };
}

export interface Team {
  id: string;
  name: string;
  isActive: boolean;
  revision: string;
}
export interface CoreTeamsApi {
  list(cursor?: string): Promise<{ teams: Team[]; nextCursor: string | null }>;
  read(id: string): Promise<Team>;
  create(body: { commandId: string; teamId: string; name: string }): Promise<CoreReceipt<Team>>;
  rename(
    id: string,
    body: { commandId: string; expectedRevision: string; patch: { name: string } },
  ): Promise<CoreReceipt<Team>>;
  deactivate(
    id: string,
    body: { commandId: string; expectedRevision: string },
  ): Promise<CoreReceipt<Team>>;
  command(id: string): Promise<CoreReceipt<Team> | { state: string; commandId: string }>;
  reconcile(id: string): Promise<CoreReceipt<Team> | { state: string; commandId: string }>;
}

/** #936 Not Ready reasons per tenant — the whole list is edited in a single command */
export interface NotReadyReason {
  code: string;
  labelTh: string;
  labelEn: string;
  isActive: boolean;
  inUse: boolean;
}
export interface NotReadyReasons {
  id: string;
  revision: string;
  reasons: NotReadyReason[];
}
export interface NotReadyReasonDraft {
  code?: string;
  labelTh: string;
  labelEn: string;
  isActive: boolean;
}
export interface CoreNotReadyReasonsApi {
  read(): Promise<NotReadyReasons>;
  save(body: {
    commandId: string;
    expectedRevision: string;
    reasons: NotReadyReasonDraft[];
  }): Promise<CoreReceipt<NotReadyReasons>>;
}

/** #1325 the work rules of every Agent of the tenant */
export interface AgentPolicyView {
  canEdit: boolean;
  policy: { revision: number; missedOfferLimit: number | null; notReadyReasonRequired: boolean };
  lastSaved: { at: string; byName: string | null } | null;
}
export interface AgentPolicyApi {
  read(): Promise<AgentPolicyView>;
  save(body: {
    expectedRevision: number;
    missedOfferLimit: number | null;
    notReadyReasonRequired: boolean;
  }): Promise<AgentPolicyView>;
}
