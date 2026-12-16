import { createBusinessHoursApi, type BusinessHoursApi } from '../business-hours/api.js';
import { createDispositionsApi, type DispositionsApi } from '../dispositions/api.js';
import { createConfigApi, type ConfigApi } from './config-api.js';
export type CatalogKind = 'queues' | 'skills';
/** AM2.1: how a managed queue offers its calls and how long its callers wait; times are in seconds. */
export interface QueueDistribution {
  offerTimeoutSec: number;
  noAnswerRestSec: number;
  maxWaitSec: number;
  limitAction: 'HANGUP' | 'OVERFLOW_QUEUE';
  overflowQueueId: string | null;
  routingStrategy: 'LONGEST_AVAILABLE_IDLE' | 'LONGEST_SINCE_LAST_INTERACTION' | 'ROUND_ROBIN';
  priority: number;
  slaThresholdSec: number;
  slaTargetPct: number;
  /** AM2.6: waiting after which `skillRelaxBy` lower skill levels are enough, 0 = never; absent from an older API */
  skillRelaxAfterSec?: number;
  skillRelaxBy?: number;
}
/** AM2.3: when a managed queue takes calls, and what a call meets that arrives outside those hours. */
export interface QueueHours {
  /** `null` = at any time */
  businessHoursId: string | null;
  closedAction: 'HANGUP' | 'OVERFLOW_QUEUE';
  closedQueueId: string | null;
}
/** T6: where the Agents of a managed queue may transfer its calls to; a list goes with LISTED only. */
export interface QueueTransfers {
  queues: 'ALL' | 'LISTED' | 'NONE';
  queueIds: string[];
  /** the Agents that can be asked before a transfer, by team */
  agents: 'ALL' | 'LISTED' | 'NONE';
  teamIds: string[];
}
/** AM2.4: whether the recorded calls of a managed queue are transcribed. */
export interface QueueTranscription {
  mode: 'OFF' | 'AUTOMATIC' | 'MANUAL';
  language: string;
}
export interface CatalogItem {
  id: string;
  name: string;
  teamId: string | null;
  legacy: boolean;
  voiceConfigVersion: number | null;
  configRevision?: number;
  revision?: number;
  code?: string | null;
  isActive?: boolean;
  recordingEnabled?: boolean;
  /** AM2.4: the Agent may pause the recording of a call; absent from an older API */
  recordingPauseEnabled?: boolean;
  /** absent from an API before AM2.4 */
  transcription?: QueueTranscription;
  policy?: { offerTimeoutSec: number; maxTotalPreanswerSec: number; terminalAction: string } | null;
  /** absent from an API before AM2.1, null for a legacy queue */
  distribution?: QueueDistribution | null;
  /** absent from an API before AM2.3, null for a legacy queue */
  hours?: QueueHours | null;
  /** absent where no call can be transferred, null for a legacy queue */
  transfers?: QueueTransfers | null;
}
export interface Capabilities {
  version: number;
  canWrite: boolean;
  configuration: { ready: boolean; reasons: string[] };
  managedRouting: { ready: boolean; reasons: string[] };
  /** AM2.4: whether calls can be transcribed here; absent from an older API */
  transcription?: { ready: boolean; reasons: string[] };
  policyRevision: number | null;
  sourceKind: string | null;
  limits: Record<string, { used: number; limit: number }> | null;
}
export class CatalogApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export interface CatalogApi {
  config?: ConfigApi;
  /** AM2.2: what Agents record after the calls of a queue */
  dispositions?: DispositionsApi;
  /** AM2.3: the schedules a queue may follow */
  businessHours?: BusinessHoursApi;
  capabilities(): Promise<Capabilities>;
  teams(): Promise<{ items: { id: string; name: string }[] }>;
  list(
    kind: CatalogKind,
    cursor?: string,
  ): Promise<{ items: CatalogItem[]; nextCursor: string | null }>;
  detail(kind: CatalogKind, id: string): Promise<CatalogItem>;
  create(
    kind: CatalogKind,
    body: { commandId: string; name: string; teamId: string; code?: string },
  ): Promise<CatalogItem>;
  command(id: string): Promise<{ state: 'SUCCEEDED'; result: CatalogItem }>;
}
export function createCatalogApi(options: {
  baseUrl: string;
  accessToken(): string | undefined;
}): CatalogApi {
  async function request(path: string, body?: unknown) {
    const token = options.accessToken();
    if (!token) throw new CatalogApiError(401, 'UNAUTHORIZED');
    const response = await fetch(
      `${options.baseUrl.replace(/\/$/, '')}/api/v1/tenant-voice/${path}`,
      {
        method: body ? 'POST' : 'GET',
        cache: 'no-store',
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    if (!response.ok) {
      let code =
        response.status === 401 ? 'UNAUTHORIZED' : response.status === 403 ? 'FORBIDDEN' : 'FAILED';
      try {
        const data = await response.json();
        if (typeof data.code === 'string') code = data.code;
      } catch {}
      throw new CatalogApiError(response.status, code);
    }
    return response.json();
  }
  return {
    config: createConfigApi(options),
    dispositions: createDispositionsApi(options),
    businessHours: createBusinessHoursApi(options),
    capabilities: () => request('capabilities'),
    teams: () => request('teams'),
    list: (kind, cursor) =>
      request(`${kind}?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
    detail: (kind, id) => request(`${kind}/${encodeURIComponent(id)}`),
    create: (kind, body) => request(kind, body),
    command: (id) => request(`commands/${encodeURIComponent(id)}`),
  };
}
