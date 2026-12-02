/**
 * #1095: Console client of the tenant's chat settings (`/api/v1/chat/settings`) — the Agent chat cap shared by every chat channel
 */
import { createChannelHttp, isObject, type ChannelHttpOptions, type LastSaved } from './http.js';

export interface ChatSettings {
  tenantId: string;
  canEdit: boolean;
  settings: { revision: number; maxChatsPerAgent: number };
  lastSaved: LastSaved | null;
}

export interface ChatSettingsApi {
  get(): Promise<ChatSettings>;
  save(input: { expectedRevision: number; maxChatsPerAgent: number }): Promise<ChatSettings>;
}

const PATH = '/api/v1/chat/settings';

export function isChatSettings(value: unknown): value is ChatSettings {
  return (
    isObject(value) &&
    typeof value.tenantId === 'string' &&
    typeof value.canEdit === 'boolean' &&
    isObject(value.settings) &&
    Number.isInteger(value.settings.revision) &&
    Number.isInteger(value.settings.maxChatsPerAgent)
  );
}

export function createChatSettingsApi(options: ChannelHttpOptions): ChatSettingsApi {
  const http = createChannelHttp(options);
  return {
    get: () => http.json('GET', PATH, isChatSettings),
    save: (input) => http.json('PUT', PATH, isChatSettings, input),
  };
}
