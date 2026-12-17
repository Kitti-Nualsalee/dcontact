/** #1321 (AM6): one list over the audits of every settings module */
export const HISTORY_MODULES = [
  'routing',
  'people',
  'organization',
  'security',
  'channels',
  'hours',
  'dispositions',
  'prompts',
  'flows',
  'embedding',
  'menu',
  'quality',
  'wfm',
] as const;
export type HistoryModule = (typeof HISTORY_MODULES)[number];

export type ChangeValue = string | number | boolean | null;
export interface HistoryChange {
  field: string;
  /** absent when only the name of the field may be shown */
  before?: ChangeValue;
  after?: ChangeValue;
}
export interface HistoryItem {
  id: string;
  at: string;
  module: HistoryModule;
  action: string;
  actor: { id: string | null; name: string | null };
  object: { type: string; id: string | null; name: string | null };
  changes: HistoryChange[];
  reason: string | null;
}
export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
  actors?: { id: string; name: string }[];
}
export interface HistoryFilter {
  module?: HistoryModule;
  actorId?: string;
  objectId?: string;
  from?: string;
  to?: string;
}

export class ConfigHistoryApiError extends Error {
  constructor(readonly status: number) {
    super(`configuration history API failed with HTTP ${status}`);
    this.name = 'ConfigHistoryApiError';
  }
}

export type ConfigHistoryApi = (
  query: HistoryFilter & { cursor?: string; limit?: number },
  signal?: AbortSignal,
) => Promise<HistoryPage>;

export function createConfigHistoryApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): ConfigHistoryApi {
  const request = input.fetch ?? globalThis.fetch;
  return async (query, signal) => {
    const token = input.accessToken();
    if (!token) throw new ConfigHistoryApiError(401);
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined && value !== '') params.set(key, String(value));
    let response: Response;
    try {
      response = await request(
        `${input.baseUrl.replace(/\/$/, '')}/api/v1/config-history?${params}`,
        { headers: { authorization: `Bearer ${token}` }, signal },
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ConfigHistoryApiError(0);
    }
    if (!response.ok) throw new ConfigHistoryApiError(response.status);
    return (await response.json()) as HistoryPage;
  };
}
