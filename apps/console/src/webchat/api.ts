/**
 * #1095: Console client of `/api/v1/webchat/widgets` (several widgets per tenant, one row per widget)
 *
 * tenant and actor come from the bearer token the gateway has verified — the body holds only the settings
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

export { ChannelApiError as WebchatApiError };

export interface WebchatWidget {
  id: string;
  revision: number;
  updatedAt: string;
  displayName: string;
  enabled: boolean;
  queueId: string | null;
  /** list answers only; null when the queue is gone */
  queueName?: string | null;
  allowedOrigins: string[];
  greetingTh: string;
  greetingEn: string;
  idleTimeoutSec: number;
  hasIcon: boolean;
  iconUpdatedAt: string | null;
}

export type WebchatQueueOption = ChannelQueueOption;

export interface WebchatList {
  tenantId: string;
  canEdit: boolean;
  widgets: WebchatWidget[];
  queues: WebchatQueueOption[];
}

export interface WebchatSettings {
  tenantId: string;
  canEdit: boolean;
  widget: WebchatWidget;
  /** when the settings were last saved and by whom; null when unknown */
  lastSaved: LastSaved | null;
  queues: WebchatQueueOption[];
}

export interface WebchatFields {
  displayName: string;
  enabled: boolean;
  queueId: string | null;
  allowedOrigins: string[];
  greetingTh: string;
  greetingEn: string;
  idleTimeoutSec: number;
}

/** `id` is made once per create form: a create sent again after its answer was lost finds the widget it made */
export interface WebchatCreateInput extends WebchatFields {
  id: string;
}

export interface WebchatSaveInput extends WebchatFields {
  expectedRevision: number;
}

export interface WebchatApi {
  list(): Promise<WebchatList>;
  get(id: string): Promise<WebchatSettings>;
  create(input: WebchatCreateInput): Promise<WebchatSettings>;
  save(id: string, input: WebchatSaveInput): Promise<WebchatSettings>;
  putIcon(id: string, file: Blob): Promise<WebchatSettings>;
  deleteIcon(id: string): Promise<WebchatSettings>;
  /** the icon image; null when the widget has none */
  icon(id: string, version: string | null): Promise<Blob | null>;
}

const PATH = '/api/v1/webchat/widgets';

function isWidget(value: unknown): value is WebchatWidget {
  if (!isObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    Number.isInteger(value.revision) &&
    typeof value.enabled === 'boolean' &&
    nullableString(value.queueId) &&
    Array.isArray(value.allowedOrigins) &&
    value.allowedOrigins.every((origin) => typeof origin === 'string') &&
    Number.isInteger(value.idleTimeoutSec)
  );
}

/** a response that does not have the documented shape is a server fault, not something to render */
export function isWebchatList(value: unknown): value is WebchatList {
  return (
    isObject(value) &&
    typeof value.tenantId === 'string' &&
    typeof value.canEdit === 'boolean' &&
    Array.isArray(value.widgets) &&
    value.widgets.every(isWidget) &&
    Array.isArray(value.queues)
  );
}

export function isWebchatSettings(value: unknown): value is WebchatSettings {
  return (
    isObject(value) &&
    typeof value.tenantId === 'string' &&
    typeof value.canEdit === 'boolean' &&
    isWidget(value.widget) &&
    Array.isArray(value.queues)
  );
}

const normalizeWidget = (widget: WebchatWidget): WebchatWidget => ({
  ...widget,
  displayName: widget.displayName ?? '',
  greetingTh: widget.greetingTh ?? '',
  greetingEn: widget.greetingEn ?? '',
  hasIcon: widget.hasIcon === true,
  iconUpdatedAt: widget.iconUpdatedAt ?? null,
});

const normalize = (settings: WebchatSettings): WebchatSettings => ({
  ...settings,
  lastSaved: settings.lastSaved ?? null,
  widget: normalizeWidget(settings.widget),
});

export function createWebchatApi(options: ChannelHttpOptions): WebchatApi {
  const http = createChannelHttp(options);
  const one = (id: string) => `${PATH}/${encodeURIComponent(id)}`;
  const readIcon = cachedIcons((id, version) =>
    http.blob(`${one(id)}/icon${version ? `?v=${encodeURIComponent(version)}` : ''}`),
  );
  const detail = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
    normalize(await http.json(method, path, isWebchatSettings, body));
  return {
    async list() {
      const list = await http.json('GET', PATH, isWebchatList);
      return { ...list, widgets: list.widgets.map(normalizeWidget) };
    },
    get: (id) => detail('GET', one(id)),
    create: (input) => detail('POST', PATH, input),
    save: (id, input) => detail('PUT', one(id), input),
    async putIcon(id, file) {
      return normalize(await http.bytes(`${one(id)}/icon`, file, file.type, isWebchatSettings));
    },
    deleteIcon: (id) => detail('DELETE', `${one(id)}/icon`),
    icon: readIcon,
  };
}
