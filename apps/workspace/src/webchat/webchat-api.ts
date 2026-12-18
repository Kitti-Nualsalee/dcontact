import { AgentApiError } from '../agent-api.js';
import type { FlowDataItem, FlowHandoff } from '../flow-data.js';

/** #1044: the Agent's web chats — the calls behind `/api/v1/workspace/agent/webchat`. */
export type WebchatEndReason =
  | 'CUSTOMER_ENDED'
  | 'AGENT_ENDED'
  | 'IDLE_TIMEOUT'
  | 'CUSTOMER_LEFT'
  // #1201 the flow finished the chat itself; an Agent does not normally hold one
  | 'FLOW_ENDED';

export interface WebchatMessage {
  id: string;
  at: string;
  from: 'visitor' | 'agent' | 'system';
  text?: string;
  event?: 'AGENT_JOINED' | WebchatEndReason;
  /** the id this client gave a message it sent, to match the server copy with the one still on screen */
  clientId?: string;
  /** LINE only: a customer message that is not text; the value is LINE's message type */
  other?: string;
  /** LINE only, on the Agent's messages: absent = delivered (or a web chat) */
  delivery?: 'SENDING' | 'FAILED';
  /** #1201 written by the tenant's automated flow before the chat reached the Agent */
  bot?: boolean;
}

export type WebchatChannel = 'WEBCHAT' | 'LINE';
export type WebchatDelivery = 'SENDING' | 'SENT' | 'FAILED';

export interface WebchatChat {
  interactionId: string;
  channel: WebchatChannel;
  state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP';
  visitorLabel: string;
  origin: string;
  /** #1095: the channel the chat came in through, as the Admin named it; null when it was removed */
  channelId?: string | null;
  channelName?: string | null;
  channelHasIcon?: boolean;
  /** changes whenever the channel's icon does; null without an icon. It names the version of the icon to read */
  channelIconUpdatedAt?: string | null;
  queueName: string | null;
  queuedAt: string;
  offerExpiresAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: WebchatEndReason | null;
  /** null for LINE: nobody can tell whether a LINE user is online */
  visitorOnline: boolean | null;
  idleClosesAt: string | null;
  lastMessage: WebchatMessage | null;
  visitorMessageCount: number;
  /** #1201 what the automated flow gathered (older APIs leave it out) */
  flowData?: FlowDataItem[];
  /** #1331 what a bot said when it handed the chat over */
  flowHandoff?: FlowHandoff | null;
}

export interface WebchatApi {
  chats(): Promise<{ maxChatsPerAgent: number; chats: WebchatChat[] }>;
  messages(
    interactionId: string,
    after?: string | null,
  ): Promise<{ messages: WebchatMessage[]; cursor: string | null }>;
  deliveries(
    interactionId: string,
  ): Promise<{ deliveries: { id: string; delivery: WebchatDelivery }[] }>;
  accept(interactionId: string): Promise<void>;
  send(interactionId: string, input: { commandId: string; text: string }): Promise<WebchatMessage>;
  end(interactionId: string): Promise<void>;
  /** the channel's icon image; null when it has none. Any other failure rejects, so the caller can ask again */
  channelIcon?(
    channel: WebchatChannel,
    channelId: string,
    version?: string | null,
  ): Promise<Blob | null>;
}

type Send = (path: string, init: RequestInit) => Promise<Response>;

export function createWebchatApi(send: Send): WebchatApi {
  const base = '/api/v1/workspace/agent/webchat';
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await send(`${base}${path}`, {
      ...init,
      cache: 'no-store',
      ...(init.body ? { headers: { 'content-type': 'application/json' } } : {}),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code =
        body && typeof body === 'object' && 'code' in body && typeof body.code === 'string'
          ? body.code
          : 'REQUEST_FAILED';
      throw new AgentApiError(response.status, code);
    }
    return body as T;
  }
  const chat = (interactionId: string) => `/${encodeURIComponent(interactionId)}`;
  return {
    chats: () => call(''),
    messages: (interactionId, after) =>
      call(`${chat(interactionId)}/messages${after ? `?after=${encodeURIComponent(after)}` : ''}`),
    deliveries: (interactionId) => call(`${chat(interactionId)}/deliveries`),
    async accept(interactionId) {
      await call(`${chat(interactionId)}/accept`, { method: 'POST' });
    },
    async send(interactionId, input) {
      const sent = await call<{ message: WebchatMessage }>(`${chat(interactionId)}/messages`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return sent.message;
    },
    async end(interactionId) {
      await call(`${chat(interactionId)}/end`, { method: 'POST' });
    },
    async channelIcon(channel, channelId, version) {
      const response = await send(
        `${base}/channels/${channel === 'LINE' ? 'line' : 'webchat'}/${encodeURIComponent(channelId)}/icon${version ? `?v=${encodeURIComponent(version)}` : ''}`,
        { cache: 'default' },
      );
      if (response.status === 404) return null;
      if (!response.ok) throw new AgentApiError(response.status, 'REQUEST_FAILED');
      return response.blob();
    },
  };
}
