/** #1086: client of `/api/v1/outbound/preview-campaigns` — preview campaigns of a team */

export type CampaignStatus = 'DRAFT' | 'RUNNING' | 'PAUSED' | 'COMPLETED';
export type RecordStatus =
  'READY' | 'HELD' | 'DIALING' | 'CONNECTED' | 'DONE' | 'EXHAUSTED' | 'SUPPRESSED';
export type Purpose = 'SERVICE' | 'COLLECTION' | 'MARKETING';

export interface CampaignSettings {
  name: string;
  purpose: Purpose;
  /** ISO weekdays, 1 = Monday … 7 = Sunday */
  windowDays: number[];
  windowFrom: string;
  windowTo: string;
  timezone: string;
  maxAttempts: number;
  minGapMinutes: number;
}

export interface Campaign extends CampaignSettings {
  id: string;
  ownerTeamId: string;
  queueId: string;
  status: CampaignStatus;
  version: number;
  counts: Record<RecordStatus, number>;
}

export interface CampaignRecord {
  id: string;
  campaignId: string;
  contactId: string;
  status: RecordStatus;
  attempts: number;
  nextAttemptAt: string | null;
  heldByUserId: string | null;
  lastReasonCode: string | null;
  lastDisposition: string | null;
  version: number;
  /** null when the campaign's team may not see this customer */
  contactName: string | null;
  customerVisible: boolean;
}

export interface CampaignOptions {
  role: 'ADMIN' | 'SUPERVISOR';
  teams: { id: string; name: string; queues: { id: string; name: string }[] }[];
  purposes: Purpose[];
  limits: { addMax: number; nameMax: number };
}

export type CampaignInput = CampaignSettings & { queueId: string; ownerTeamId?: string };

export class OutboundApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly field?: string,
  ) {
    super(`Outbound request failed (${status}${code ? ` ${code}` : ''})`);
  }
}

export interface OutboundApi {
  campaigns(): Promise<{ items: Campaign[] }>;
  options(): Promise<CampaignOptions>;
  create(input: CampaignInput): Promise<Campaign>;
  update(id: string, input: CampaignInput & { expectedVersion: number }): Promise<Campaign>;
  setStatus(
    id: string,
    input: { status: CampaignStatus; expectedVersion: number },
  ): Promise<Campaign>;
  addContacts(id: string, contactIds: string[]): Promise<{ added: number; alreadyIn: number }>;
  records(id: string, status?: RecordStatus): Promise<{ items: CampaignRecord[] }>;
}

export function createOutboundApi(options: {
  baseUrl: string;
  accessToken(): string | undefined;
}): OutboundApi {
  const root = `${options.baseUrl.replace(/\/$/, '')}/api/v1/outbound/preview-campaigns`;
  async function call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) {
    const token = options.accessToken();
    if (!token) throw new OutboundApiError(401);
    const response = await fetch(`${root}${path}`, {
      method,
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => undefined)) as
        { code?: unknown; field?: unknown } | undefined;
      throw new OutboundApiError(
        response.status,
        typeof failure?.code === 'string' ? failure.code : undefined,
        typeof failure?.field === 'string' ? failure.field : undefined,
      );
    }
    return (await response.json()) as T;
  }
  const id = (value: string) => `/${encodeURIComponent(value)}`;
  return {
    campaigns: () => call('GET', ''),
    options: () => call('GET', '/options'),
    create: (input) => call('POST', '', input),
    update: (campaignId, input) => call('PUT', id(campaignId), input),
    setStatus: (campaignId, input) => call('POST', `${id(campaignId)}/status`, input),
    addContacts: (campaignId, contactIds) =>
      call('POST', `${id(campaignId)}/contacts`, { contactIds }),
    records: (campaignId, status) =>
      call(
        'GET',
        `${id(campaignId)}/records${status ? `?status=${encodeURIComponent(status)}` : ''}`,
      ),
  };
}
