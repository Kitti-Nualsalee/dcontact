/**
 * #1095: Console client of `/api/v1/line/channels` (several LINE Official Accounts per tenant)
 *
 * tenant and actor come from the bearer token the gateway has verified. The API never returns the channel
 * secret or the access token: only whether each is stored and its last characters.
 */
import {
  ChannelApiError,
  cachedIcons,
  createChannelHttp,
  isObject,
  nullableString,
  type ChannelHttpOptions,
  type ChannelQueueOption,
  type LastSaved,
} from '../customer-channels/http.js';

export { ChannelApiError as LineApiError };

export interface LineChannel {
  id: string;
  revision: number;
  updatedAt: string;
  displayName: string;
  /** name of the LINE bot the stored token belongs to; empty until a token was checked */
  botName: string;
  enabled: boolean;
  queueId: string | null;
  queueName?: string | null;
  lineChannelId: string;
  autoReplyText: string;
  idleTimeoutSec: number;
  hasChannelSecret: boolean;
  hasAccessToken: boolean;
  channelSecretHint: string | null;
  accessTokenHint: string | null;
  credentialsVerifiedAt: string | null;
  /** path LINE must call */
  webhookPath: string | null;
  hasIcon: boolean;
  iconUpdatedAt: string | null;
}

export type LineQueueOption = ChannelQueueOption;

export interface LineList {
  tenantId: string;
  canEdit: boolean;
  channels: LineChannel[];
  queues: LineQueueOption[];
}

export interface LineSettings {
  tenantId: string;
  canEdit: boolean;
  channel: LineChannel;
  /** when the settings were last saved and by whom; null when unknown */
  lastSaved: LastSaved | null;
  queues: LineQueueOption[];
}

/** `channelSecret` and `accessToken` are left out to keep the stored ones */
export interface LineFields {
  displayName: string;
  enabled: boolean;
  queueId: string | null;
  lineChannelId: string;
  channelSecret?: string;
  accessToken?: string;
  autoReplyText: string;
  idleTimeoutSec: number;
}

/** `id` is made once per create form: a create sent again after its answer was lost finds the channel it made */
export interface LineCreateInput extends LineFields {
  id: string;
}

export interface LineSaveInput extends LineFields {
  expectedRevision: number;
}

export interface LineApi {
  list(): Promise<LineList>;
  get(id: string): Promise<LineSettings>;
  create(input: LineCreateInput): Promise<LineSettings>;
  save(id: string, input: LineSaveInput): Promise<LineSettings>;
  putIcon(id: string, file: Blob): Promise<LineSettings>;
  deleteIcon(id: string): Promise<LineSettings>;
  /** the icon image; null when the channel has none */
  icon(id: string, version: string | null): Promise<Blob | null>;
}

const PATH = '/api/v1/line/channels';

function isChannel(value: unknown): value is LineChannel {
  if (!isObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    Number.isInteger(value.revision) &&
    typeof value.enabled === 'boolean' &&
    nullableString(value.queueId) &&
    Number.isInteger(value.idleTimeoutSec) &&
    typeof value.hasChannelSecret === 'boolean' &&
    typeof value.hasAccessToken === 'boolean' &&
    nullableString(value.channelSecretHint) &&
    nullableString(value.accessTokenHint) &&
    nullableString(value.webhookPath)
  );
}

/** a response that does not have the documented shape is a server fault, not something to render */
export function isLineList(value: unknown): value is LineList {
  return (
    isObject(value) &&
    typeof value.tenantId === 'string' &&
    typeof value.canEdit === 'boolean' &&
    Array.isArray(value.channels) &&
    value.channels.every(isChannel) &&
    Array.isArray(value.queues)
  );
}

export function isLineSettings(value: unknown): value is LineSettings {
  return (
    isObject(value) &&
    typeof value.tenantId === 'string' &&
    typeof value.canEdit === 'boolean' &&
    isChannel(value.channel) &&
    Array.isArray(value.queues)
  );
}

const normalizeChannel = (channel: LineChannel): LineChannel => ({
  ...channel,
  displayName: channel.displayName ?? '',
  lineChannelId: channel.lineChannelId ?? '',
  autoReplyText: channel.autoReplyText ?? '',
  botName: channel.botName ?? '',
  credentialsVerifiedAt: channel.credentialsVerifiedAt ?? null,
  hasIcon: channel.hasIcon === true,
  iconUpdatedAt: channel.iconUpdatedAt ?? null,
});

const normalize = (settings: LineSettings): LineSettings => ({
  ...settings,
  lastSaved: settings.lastSaved ?? null,
  channel: normalizeChannel(settings.channel),
});

export function createLineApi(options: ChannelHttpOptions): LineApi {
  const http = createChannelHttp(options);
  const one = (id: string) => `${PATH}/${encodeURIComponent(id)}`;
  const readIcon = cachedIcons((id, version) =>
    http.blob(`${one(id)}/icon${version ? `?v=${encodeURIComponent(version)}` : ''}`),
  );
  const detail = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
    normalize(await http.json(method, path, isLineSettings, body));
  return {
    async list() {
      const list = await http.json('GET', PATH, isLineList);
      return { ...list, channels: list.channels.map(normalizeChannel) };
    },
    get: (id) => detail('GET', one(id)),
    create: (input) => detail('POST', PATH, input),
    save: (id, input) => detail('PUT', one(id), input),
    async putIcon(id, file) {
      return normalize(await http.bytes(`${one(id)}/icon`, file, file.type, isLineSettings));
    },
    deleteIcon: (id) => detail('DELETE', `${one(id)}/icon`),
    icon: readIcon,
  };
}
