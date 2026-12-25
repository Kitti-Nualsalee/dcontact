/**
 * #1201 round 2: client of `/api/v1/flows` and `/api/v1/business-hours` (ADR-042).
 *
 * - tenant and actor come from the bearer token only
 * - errors are a closed code; the message shown is translated from the code in the Console
 * - a failed publish carries the diagnostics that blocked it
 */
import type {
  DataTableColumn,
  FlowDiagnostic,
  FlowDocumentV1,
  FlowFamily,
  FlowTraceEntry,
  WeeklyWindow,
} from '@d-contact/flow-engine';

import { createVoicePromptApi, type VoicePromptApi } from './prompts-api.js';
import { createAutomationApi, type AutomationApi } from './automation-api.js';
import { createDataTableApi, type DataTableApi } from './data-tables-api.js';
import type { CompiledSubflowContract, SimulatorScript } from '@d-contact/flow-engine';

export type FlowEntryKind = 'WEBCHAT_WIDGET' | 'LINE_CHANNEL' | 'VOICE_DESTINATION';

/** which flows an entry point can run */
export function entryFamily(kind: FlowEntryKind): FlowFamily {
  return kind === 'VOICE_DESTINATION' ? 'VOICE' : 'CHAT';
}

export interface FlowEntry {
  kind: FlowEntryKind;
  id: string;
  name: string;
  enabled: boolean;
  flowId: string | null;
  revision: number;
}

export type FlowKind = 'FLOW' | 'SUBFLOW';

export interface FlowSummary {
  id: string;
  name: string;
  description: string;
  family: FlowFamily;
  /** #1372 6e absent from servers before it */
  kind?: FlowKind;
  /** #1372 6e SUBFLOW: flows whose draft or published version calls it */
  callers?: { id: string; name: string }[];
  revision: number;
  publishedVersion: number | null;
  draftVersion: number | null;
  updatedAt: string;
  entries: FlowEntry[];
}

export type FlowVersionStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface FlowVersionSummary {
  id: string;
  version: number;
  status: FlowVersionStatus;
  note: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface FlowVersionDetail extends FlowVersionSummary {
  document: FlowDocumentV1;
  diagnostics: FlowDiagnostic[];
}

export interface FlowOptions {
  /** `voice`: the queue is ready to take calls from a voice flow */
  queues: { id: string; name: string; voice: boolean }[];
  businessHours: { id: string; name: string; status: 'DRAFT' | 'ACTIVE'; timezone: string }[];
  entries: FlowEntry[];
  /** #1331 bots a BOT step can hand the chat to (a practice bot carries its script for the trial) */
  participants?: {
    id: string;
    name: string;
    kind: 'SIMULATOR' | 'EXTERNAL_HTTP' | 'VOICE_SIP';
    enabled: boolean;
    /** false when the server would refuse it, such as an outside bot behind an endpoint that is off */
    usable?: boolean;
    script: SimulatorScript | null;
  }[];
  /** #1331 endpoints an API step can call */
  connections?: { id: string; name: string; enabled: boolean }[];
  /** #1372 6e published subflows a SUBFLOW step can call, with what each takes and gives back */
  subflows?: FlowSubflowOption[];
  /** #1372 6f tables a LOOKUP step can read, with their columns */
  dataTables?: { id: string; name: string; columns: DataTableColumn[] }[];
}

export interface FlowSubflowOption {
  id: string;
  name: string;
  family: FlowFamily;
  contract: CompiledSubflowContract;
}

export interface BusinessHoursSchedule {
  id: string;
  name: string;
  timezone: string;
  weekly: WeeklyWindow[];
  status: 'DRAFT' | 'ACTIVE';
  updatedAt: string;
  usedBy: { id: string; name: string }[];
}

export type FlowRunOutcome = 'QUEUED' | 'ENDED' | 'TRANSFERRED' | 'ABANDONED' | 'FAILED';

export interface FlowRunQuery {
  days?: number;
  versionId?: string;
}

/** What a flow did with real work in a period (runs are kept 30 days after they end). */
export interface FlowRunSummary {
  days: number;
  since: string;
  versionId: string | null;
  total: number;
  inProgress: number;
  outcomes: Record<FlowRunOutcome, number>;
  steps: { nodeId: string; runs: number; ports: Record<string, number>; failures: number }[];
  stoppedAt: { nodeId: string; outcome: 'ABANDONED' | 'FAILED'; runs: number }[];
}

export interface FlowRunItem {
  id: string;
  versionId: string;
  version: number;
  entryKind: string;
  entryId: string;
  status: string;
  outcome: FlowRunOutcome | null;
  nodeId: string | null;
  failureReason: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface FlowRunDetail extends FlowRunItem {
  trace: FlowTraceEntry[];
  traceDropped: number;
  /** the server left out what the customer typed (only an Admin sees it) */
  valuesHidden: boolean;
  /** #1372 6e names of the subflows its steps belong to */
  subflows?: { id: string; name: string }[];
}

export class FlowApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly field: string | undefined = undefined,
    readonly diagnostics: readonly FlowDiagnostic[] = [],
  ) {
    super(code ?? `Flow API failed with HTTP ${status}`);
    this.name = 'FlowApiError';
  }
}

export interface FlowApi {
  list(): Promise<{ canEdit: boolean; flows: FlowSummary[] }>;
  options(): Promise<FlowOptions>;
  create(body: {
    name: string;
    description?: string;
    family: FlowFamily;
    /** #1372 6e fixed once created */
    kind?: FlowKind;
    /** imported or duplicated: the first draft; otherwise the server's starter document */
    document?: FlowDocumentV1;
  }): Promise<FlowSummary>;
  detail(
    flowId: string,
  ): Promise<{ canEdit: boolean; flow: FlowSummary; versions: FlowVersionSummary[] }>;
  update(
    flowId: string,
    body: { name?: string; description?: string; expectedRevision: number },
  ): Promise<FlowSummary>;
  version(flowId: string, versionId: string): Promise<FlowVersionDetail>;
  saveDraft(
    flowId: string,
    body: { document: FlowDocumentV1; note?: string; expectedUpdatedAt?: string },
  ): Promise<FlowVersionSummary & { diagnostics: FlowDiagnostic[] }>;
  createDraft(flowId: string, fromVersionId: string): Promise<FlowVersionSummary>;
  discardDraft(flowId: string): Promise<{ discarded: number }>;
  publish(
    flowId: string,
    body: { note?: string; versionId?: string },
  ): Promise<FlowVersionSummary & { diagnostics: FlowDiagnostic[] }>;
  bindEntry(
    kind: FlowEntryKind,
    entryId: string,
    body: { flowId: string | null; expectedRevision: number },
  ): Promise<FlowEntry>;
  runSummary(flowId: string, query: FlowRunQuery): Promise<FlowRunSummary>;
  runs(
    flowId: string,
    query: FlowRunQuery & { outcome?: FlowRunOutcome | 'IN_PROGRESS'; cursor?: string },
  ): Promise<{ items: FlowRunItem[]; nextCursor: string | null }>;
  run(flowId: string, runId: string): Promise<FlowRunDetail>;
  businessHours(): Promise<{ canEdit: boolean; schedules: BusinessHoursSchedule[] }>;
  saveBusinessHours(
    id: string,
    body: {
      name?: string;
      timezone: string;
      weekly: WeeklyWindow[];
      status: 'DRAFT' | 'ACTIVE';
      expectedUpdatedAt?: string;
    },
  ): Promise<{ id: string; status: 'DRAFT' | 'ACTIVE'; updatedAt: string }>;
  /** #1248 */
  prompts: VoicePromptApi;
  /** #1331 */
  automation: AutomationApi;
  /** #1372 6f */
  dataTables: DataTableApi;
}

export function createFlowApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): FlowApi {
  const request = input.fetch ?? globalThis.fetch;
  const send = async (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<Response> => {
    const token = input.accessToken();
    if (!token) throw new FlowApiError(401, 'UNAUTHENTICATED');
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    const binary = body instanceof Blob;
    if (body !== undefined) headers['content-type'] = binary ? body.type : 'application/json';
    const response = await request(`${input.baseUrl.replace(/\/$/, '')}/api/v1${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: binary ? body : JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => undefined)) as
        Record<string, unknown> | undefined;
      throw new FlowApiError(
        response.status,
        typeof payload?.code === 'string' ? payload.code : undefined,
        typeof payload?.field === 'string' ? payload.field : undefined,
        Array.isArray(payload?.diagnostics) ? (payload.diagnostics as FlowDiagnostic[]) : [],
      );
    }
    return response;
  };
  const call = async <T>(...request: Parameters<typeof send>): Promise<T> =>
    (await (await send(...request)).json()) as T;
  const id = encodeURIComponent;
  const search = (query: Record<string, string | number | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined && value !== '') params.set(key, String(value));
    const text = params.toString();
    return text ? `?${text}` : '';
  };
  return {
    list: () => call('GET', '/flows'),
    options: () => call('GET', '/flows/options'),
    create: (body) => call('POST', '/flows', body),
    detail: (flowId) => call('GET', `/flows/${id(flowId)}`),
    update: (flowId, body) => call('PATCH', `/flows/${id(flowId)}`, body),
    version: (flowId, versionId) => call('GET', `/flows/${id(flowId)}/versions/${id(versionId)}`),
    saveDraft: (flowId, body) => call('PUT', `/flows/${id(flowId)}/draft`, body),
    createDraft: (flowId, fromVersionId) =>
      call('POST', `/flows/${id(flowId)}/draft`, { fromVersionId }),
    discardDraft: (flowId) => call('DELETE', `/flows/${id(flowId)}/draft`),
    publish: (flowId, body) => call('POST', `/flows/${id(flowId)}/publish`, body),
    bindEntry: (kind, entryId, body) =>
      call('PUT', `/flows/entries/${id(kind)}/${id(entryId)}`, body),
    runSummary: (flowId, query) =>
      call('GET', `/flows/${id(flowId)}/runs/summary${search({ ...query })}`),
    runs: (flowId, query) => call('GET', `/flows/${id(flowId)}/runs${search({ ...query })}`),
    run: (flowId, runId) => call('GET', `/flows/${id(flowId)}/runs/${id(runId)}`),
    businessHours: () => call('GET', '/business-hours'),
    saveBusinessHours: (scheduleId, body) => call('PUT', `/business-hours/${id(scheduleId)}`, body),
    prompts: createVoicePromptApi(send),
    automation: createAutomationApi(send),
    dataTables: createDataTableApi(send),
  };
}
