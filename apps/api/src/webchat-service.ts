import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  acceptWebchatOffer,
  CHAT_CHANNELS,
  type ChatChannel,
  closeOrphanWebchatOffers,
  createWebchatInteraction,
  endWebchat,
  isWebchatQueueStaffed,
  offerQueuedWebchat,
  releaseWebchatOffer,
  webchatIdleDeadline,
  WEBCHAT_MAX_WAITING,
  type WebchatEndReason,
} from '@d-contact/router';
import { findActiveAgent } from './active-agent.js';
import { readTenantMaxChatsPerAgent } from './chat-settings.js';
import { iconView } from './chat-channel-common.js';
import { WebchatError, webchatText, webchatUuid } from './webchat-errors.js';
import type { WebchatHub, WebchatNotice } from './webchat-hub.js';
import {
  hasOpenFlowRun,
  lockFlowEntry,
  openFlowRuns,
  purgeEndedRuns,
  releaseFlowRun,
  type FlowChatHost,
  type FlowHostOutcome,
} from './flow-chat-host.js';

/**
 * #1044 Web chat: the visitor's session and messages, the Agent's chats, and the background round that
 * moves chats along (offer, offer timeout, a visitor who left, silence). Assignment rules live in
 * `@d-contact/router`; this file is the channel side (ADR-001) and owns messages and notifications.
 *
 * - Every query runs in the tenant's transaction. The visitor names the tenant in the URL and proves
 *   the session with a secret whose digest is stored; nothing here reads across tenants.
 * - Messages of one conversation are written one at a time (the conversation row is locked) with a
 *   strictly increasing time, so "messages after this cursor" never skips one.
 * - A notice is published only after the transaction commits.
 */

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };

/** `messages.content_type` of a system line; the body is one of `WebchatSystemEvent` */
export const WEBCHAT_EVENT_CONTENT_TYPE = 'application/vnd.dcontact.webchat-event';
/** #1054 a LINE message that is not text (sticker, image, …); the body is LINE's message type */
export const LINE_OTHER_CONTENT_TYPE = 'application/vnd.dcontact.line-message';
/** a waiting visitor whose page stopped asking for this long has left */
export const WEBCHAT_VISITOR_GONE_MS = 120_000;
export const WEBCHAT_MAX_MESSAGES = 500;
export { WEBCHAT_MAX_WAITING };
const SEEN_REFRESH_MS = 10_000;

export type WebchatSystemEvent = 'AGENT_JOINED' | WebchatEndReason;

export interface WebchatMessageView {
  id: string;
  at: string;
  from: 'visitor' | 'agent' | 'system';
  text?: string;
  event?: WebchatSystemEvent;
  /** the id the sender gave the message, so the sender can match it with the copy it is still showing */
  clientId?: string;
  /** #1054 a customer's LINE message that is not text: LINE's type (sticker, image, video, …) */
  other?: string;
  /** #1054 an Agent's LINE message on its way to LINE; absent once LINE accepted it (and for web chat) */
  delivery?: 'SENDING' | 'FAILED';
  /** #1201 written by a flow, not by a person; shown with `from: 'agent'` so older readers still show it */
  bot?: true;
  /** #1201 the choices a flow prompt offers; the customer may tap one or type */
  quickReplies?: { id: string; label: string }[];
}

/** #1201 BOT: the chat is in a flow (automated replies), not yet waiting for an Agent */
export type WebchatVisitorStatus = 'NEW' | 'BOT' | 'WAITING' | 'ACTIVE' | 'ENDED';

export interface WebchatVisitorState {
  status: WebchatVisitorStatus;
  endReason: WebchatEndReason | null;
  /** an Agent who can take this widget's chats is signed in; meaningful before the first message */
  staffed: boolean;
  messages: WebchatMessageView[];
  /** pass as `after` to read only newer messages */
  cursor: string | null;
  /** changes whenever the status or the messages change; the long poll waits while it is equal */
  version: string;
}

export interface WebchatAgentChat {
  interactionId: string;
  /** #1054 web chat or LINE */
  channel: ChatChannel;
  state: 'ASSIGNED' | 'ACTIVE' | 'WRAPUP';
  visitorLabel: string;
  /** the site the visitor started the chat from, as the widget reported it; for LINE, the bot's name */
  origin: string;
  /** #1095 the widget or Official Account the chat came in through; null only for data from before channels had ids */
  channelId: string | null;
  /** #1095 the name the Admin gave that channel */
  channelName: string;
  /** #1095 the channel has an icon (GET workspace/agent/webchat/channels/{webchat|line}/{channelId}/icon) */
  channelHasIcon: boolean;
  /** #1095 changes whenever the channel's icon does; null without an icon. Put it in the icon URL to bust a cache */
  channelIconUpdatedAt: string | null;
  queueName: string | null;
  queuedAt: string;
  offerExpiresAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: WebchatEndReason | null;
  /** whether the visitor's page is still open; null for LINE, where nobody can tell */
  visitorOnline: boolean | null;
  /** when an active chat will close for silence if the customer does not answer; null = not counting */
  idleClosesAt: string | null;
  lastMessage: WebchatMessageView | null;
  visitorMessageCount: number;
  /** #1201 what the flow gathered before it handed the chat over, the fields it shows to the Agent */
  flowData: { key: string; label: string; value: string | number | boolean }[];
  /** #1331 what a bot said when it handed the chat over (`metadata.flow.attached.handoff`) */
  flowHandoff: { reason: string | null; summary: string | null } | null;
}

/** #1331 a bot's handoff kept on the work; only text the contract allowed reaches here */
export function flowHandoffOf(metadata: unknown): WebchatAgentChat['flowHandoff'] {
  const flow = (metadata as { flow?: { attached?: { handoff?: unknown } } } | null)?.flow;
  const handoff = flow?.attached?.handoff as { reason?: unknown; summary?: unknown } | undefined;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);
  const reason = text(handoff?.reason);
  const summary = text(handoff?.summary);
  return reason || summary ? { reason, summary } : null;
}

/** #1201 the flow's attached variables kept on the work (`metadata.flow.attached.variables`) */
export function flowDataOf(metadata: unknown): WebchatAgentChat['flowData'] {
  const flow = (metadata as { flow?: { attached?: { variables?: unknown } } } | null)?.flow;
  const variables = flow?.attached?.variables;
  if (!Array.isArray(variables)) return [];
  return variables.flatMap((entry) => {
    const item = entry as { key?: unknown; label?: unknown; value?: unknown };
    const value = item.value;
    if (
      typeof item.key !== 'string' ||
      (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
    )
      return [];
    return [
      { key: item.key, label: typeof item.label === 'string' ? item.label : item.key, value },
    ];
  });
}

const digest = (secret: string) => createHash('sha256').update(secret, 'utf8').digest();

export function messageView(row: {
  id: string;
  createdAt: Date;
  senderType: string;
  contentType: string;
  body: string;
  providerMessageId: string | null;
  clientToken: string | null;
  status?: string;
  quickReplies?: unknown;
}): WebchatMessageView {
  const base = { id: row.id, at: row.createdAt.toISOString() };
  if (row.contentType === WEBCHAT_EVENT_CONTENT_TYPE)
    return { ...base, from: 'system', event: row.body as WebchatSystemEvent };
  // #1331 a bot writes like the flow does: the visitor sees an automated answer
  if (row.senderType === 'SYSTEM' || row.senderType === 'BOT') {
    const delivery =
      row.status === 'FAILED'
        ? 'FAILED'
        : row.status === 'QUEUED' || row.status === 'SENDING'
          ? 'SENDING'
          : null;
    const replies = Array.isArray(row.quickReplies)
      ? (row.quickReplies as { id: string; label: string }[])
      : null;
    return {
      ...base,
      from: 'agent',
      bot: true,
      text: row.body,
      ...(replies?.length ? { quickReplies: replies } : {}),
      ...(delivery ? { delivery } : {}),
    };
  }
  if (row.senderType === 'AGENT') {
    const delivery =
      row.status === 'FAILED'
        ? 'FAILED'
        : row.status === 'QUEUED' || row.status === 'SENDING'
          ? 'SENDING'
          : null;
    return {
      ...base,
      from: 'agent',
      text: row.body,
      ...(row.clientToken ? { clientId: row.clientToken } : {}),
      ...(delivery ? { delivery } : {}),
    };
  }
  if (row.contentType === LINE_OTHER_CONTENT_TYPE)
    return { ...base, from: 'visitor', other: row.body.slice(0, 32) };
  // a LINE message id has no colon, so a LINE message never carries a client id
  // a visitor message is stored as `<session>:<client id>`
  const clientId = row.providerMessageId?.split(':')[1];
  return { ...base, from: 'visitor', text: row.body, ...(clientId ? { clientId } : {}) };
}

/** the icon version a chat carries: the moment the icon was set, null when the channel has none */
function channelIconVersion(
  row: { iconMime: string | null; iconUpdatedAt: Date | null } | undefined,
): string | null {
  return row?.iconMime ? (row.iconUpdatedAt?.toISOString() ?? null) : null;
}

function cursorDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && value.length <= 32) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString() === value) return parsed;
  }
  throw new WebchatError('VALIDATION_FAILED', { field: 'after' });
}

export const MESSAGE_SELECT = {
  id: true,
  createdAt: true,
  senderType: true,
  contentType: true,
  body: true,
  providerMessageId: true,
  clientToken: true,
  status: true,
  quickReplies: true,
} as const;

export interface ChatAppendInput {
  tenantId: string;
  conversationId: string;
  channelAccountId: string;
  interactionId: string | null;
  sender: 'CONTACT' | 'AGENT' | 'SYSTEM' | 'BOT';
  body: string;
  event?: boolean;
  /** #1054 a stored content type other than text, e.g. a LINE sticker */
  contentType?: string;
  providerMessageId?: string;
  clientToken?: string;
  /** #1054 an Agent's message that a worker still has to send (LINE): the row is the outbox (ADR-024) */
  outbox?: boolean;
  /** #1054 skip the per-work message limit (a LINE customer's message is never refused) */
  unlimited?: boolean;
  /** #1201 the choices of a flow prompt */
  quickReplies?: { id: string; label: string }[] | null;
  now: Date;
}

/**
 * Writes one message of a conversation. Messages of one conversation are written one at a time (the
 * conversation row is locked) with a strictly increasing time, so "messages after this cursor" never
 * skips one. A message already stored under the same provider id or client token is answered again.
 */
export async function appendChatMessage(tx: Tx, input: ChatAppendInput) {
  const { tenantId, conversationId, now } = input;
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM conversations WHERE tenant_id = ${tenantId}::uuid AND id = ${conversationId}::uuid
    FOR NO KEY UPDATE`);
  if (input.providerMessageId) {
    const repeated = await tx.message.findFirst({
      where: {
        tenantId,
        channelAccountId: input.channelAccountId,
        providerMessageId: input.providerMessageId,
      },
      select: MESSAGE_SELECT,
    });
    if (repeated) return { message: messageView(repeated), repeated: true };
  }
  if (input.clientToken) {
    const repeated = await tx.message.findFirst({
      where: { tenantId, clientToken: input.clientToken },
      select: { ...MESSAGE_SELECT, conversationId: true },
    });
    if (repeated) {
      if (repeated.conversationId !== conversationId || repeated.body !== input.body)
        throw new WebchatError('COMMAND_ID_REUSED');
      return { message: messageView(repeated), repeated: true };
    }
  }
  // the limit is per piece of work: a LINE conversation lives on across many (ADR-023)
  if (!input.event && !input.unlimited) {
    const count = await tx.message.count({
      where: input.interactionId
        ? { tenantId, interactionId: input.interactionId }
        : { tenantId, conversationId },
    });
    if (count >= WEBCHAT_MAX_MESSAGES) throw new WebchatError('MESSAGE_LIMIT');
  }
  // the newest message only, through the (tenant, conversation, created_at) index
  const [{ latest }] = await tx.$queryRaw<{ latest: Date | null }[]>(Prisma.sql`
    SELECT max(created_at) AS latest FROM messages
    WHERE tenant_id = ${tenantId}::uuid AND conversation_id = ${conversationId}::uuid`);
  // max(created_at) is a timestamp without zone that the driver reads as UTC, like every DateTime here
  const createdAt =
    latest && latest.getTime() >= now.getTime() ? new Date(latest.getTime() + 1) : now;
  const outbound = input.sender !== 'CONTACT';
  const row = await tx.message.create({
    data: {
      tenantId,
      conversationId,
      channelAccountId: input.channelAccountId,
      interactionId: input.interactionId,
      senderType: input.sender,
      direction: outbound ? 'OUTBOUND' : 'INBOUND',
      contentType: input.event ? WEBCHAT_EVENT_CONTENT_TYPE : (input.contentType ?? 'text/plain'),
      body: input.body,
      status: !outbound ? 'RECEIVED' : input.outbox ? 'QUEUED' : 'SENT',
      ...(outbound && !input.outbox ? { sentAt: createdAt } : {}),
      ...(input.outbox ? { nextAttemptAt: now } : {}),
      ...(input.providerMessageId ? { providerMessageId: input.providerMessageId } : {}),
      ...(input.clientToken ? { clientToken: input.clientToken } : {}),
      ...(input.quickReplies?.length
        ? { quickReplies: input.quickReplies as unknown as Prisma.InputJsonArray }
        : {}),
      createdAt,
    },
    select: MESSAGE_SELECT,
  });
  // A flow's message (SYSTEM) is not the Agent's: counting it would start the silence timeout of a chat
  // an Agent takes later from the time the flow last spoke.
  // #1331 nor is a bot's (BOT)
  if (!input.event && input.sender !== 'SYSTEM' && input.sender !== 'BOT')
    await tx.conversation.update({
      where: { id: conversationId },
      data:
        input.sender === 'CONTACT'
          ? { lastCustomerMessageAt: createdAt, state: 'OPEN' }
          : { lastAgentMessageAt: createdAt },
    });
  return { message: messageView(row), repeated: false };
}

/**
 * Writes what goes with a chat that ended: the web chat session's end, the system line and, when nothing
 * else is open in the conversation, its resolution. Returns the web chat sessions to notify.
 */
export async function recordChatEnd(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  reason: WebchatEndReason,
  now: Date,
): Promise<string[]> {
  const interaction = await tx.interaction.findFirst({
    where: { tenantId, id: interactionId },
    select: { conversation: { select: { id: true, channelAccountId: true } } },
  });
  const conversation = interaction?.conversation;
  if (!conversation) return [];
  const session = await tx.webchatSession.findFirst({ where: { tenantId, interactionId } });
  if (session)
    await tx.webchatSession.update({
      where: { tenantId_id: { tenantId, id: session.id } },
      data: { endReason: reason, endedAt: now },
    });
  await appendChatMessage(tx, {
    tenantId,
    conversationId: conversation.id,
    channelAccountId: conversation.channelAccountId,
    interactionId,
    sender: 'SYSTEM',
    body: reason,
    event: true,
    now,
  });
  // A LINE customer may already have written again, which opened the next piece of work.
  const stillOpen = await tx.interaction.count({
    where: {
      tenantId,
      conversationId: conversation.id,
      state: { in: ['QUEUED', 'ASSIGNED', 'ACTIVE'] },
    },
  });
  if (stillOpen === 0)
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { state: 'RESOLVED', lastResolvedAt: now },
    });
  return session ? [session.id] : [];
}

export interface WebchatServiceOptions {
  now?: () => Date;
  /**
   * #1054 the chat channels this deployment has on; work of a channel that is off is left alone (it
   * cannot be answered: nothing would send an Agent's LINE message). All of them when not given.
   */
  channels?: readonly ChatChannel[];
  /** structured diagnostics; carries ids and error names only, never message text */
  log?: (event: Record<string, unknown>) => void;
  /** #1201 runs the flow an entry point is bound to; absent = flows are off and nothing enters one */
  flows?: FlowChatHost;
}

/** A tenant still being provisioned answers like one without a widget. */
async function tenantInService(tx: Tx, tenantId: string): Promise<boolean> {
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { lifecycleStatus: true },
  });
  return tenant?.lifecycleStatus === 'ACTIVE';
}

function errorFields(error: unknown): { error: string; code: string | null } {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    error: error instanceof Error ? error.name : 'Unknown',
    code: typeof code === 'string' || typeof code === 'number' ? String(code) : null,
  };
}

export class WebchatService {
  private readonly now: () => Date;
  private readonly log: (event: Record<string, unknown>) => void;
  /** tenants that had open chats at the last look; the background round visits only these */
  private readonly activeTenants = new Set<string>();
  /** rounds started by a new chat that have not finished yet */
  private readonly kicks = new Set<Promise<unknown>>();
  private readonly outboxListeners = new Set<(tenantId: string) => void>();

  constructor(
    private readonly database: PrismaClient,
    private readonly hub: WebchatHub,
    options: WebchatServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((event) => console.error(JSON.stringify(event)));
    this.channels = options.channels ?? CHAT_CHANNELS;
    this.flows = options.flows ?? null;
  }

  private readonly channels: readonly ChatChannel[];
  private readonly flows: FlowChatHost | null;

  /** #1201 the flow host, for the other chat channels (LINE) that share this service's round */
  get flowHost(): FlowChatHost | null {
    return this.flows;
  }

  /** #1201 whether a visitor of this widget can start a chat: a bound flow answers even with no Agent */
  private async widgetAnswers(tx: Tx, tenantId: string, widgetId: string, queueId: string) {
    if (this.flows && (await this.flows.boundFlow(tx, tenantId, 'WEBCHAT_WIDGET', widgetId)))
      return true;
    return isWebchatQueueStaffed(tx, tenantId, queueId);
  }

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  // ───────────────────────────── visitor ─────────────────────────────

  /** Where the widget may be embedded; null when the widget does not exist or is turned off. */
  async embedPolicy(
    tenantValue: string,
    widgetValue: string,
  ): Promise<{
    allowedOrigins: string[];
    tenantName: string;
    iconUpdatedAt: string | null;
  } | null> {
    const tenantId = webchatUuid(tenantValue);
    const widgetId = webchatUuid(widgetValue);
    return this.tenant(tenantId, async (tx) => {
      if (!(await tenantInService(tx, tenantId))) return null;
      const widget = await tx.webchatWidget.findFirst({
        where: { tenantId, id: widgetId, enabled: true },
        select: { allowedOrigins: true, iconMime: true, iconUpdatedAt: true },
      });
      if (!widget) return null;
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      return {
        allowedOrigins: [...widget.allowedOrigins],
        tenantName: tenant?.name ?? '',
        iconUpdatedAt: iconView(widget).iconUpdatedAt,
      };
    });
  }

  /**
   * #1095 the icon a visitor sees on the chat button and in the chat header. Only a switched on widget of a
   * tenant in service has one to show; anything else is null, like a widget without an icon.
   */
  async publicIcon(
    tenantValue: string,
    widgetValue: string,
    isCached: (updatedAt: Date) => boolean = () => false,
  ): Promise<{ bytes: Uint8Array | null; mime: string; updatedAt: Date } | null> {
    const tenantId = webchatUuid(tenantValue);
    const widgetId = webchatUuid(widgetValue);
    return this.tenant(tenantId, async (tx) => {
      if (!(await tenantInService(tx, tenantId))) return null;
      const where = { tenantId, id: widgetId, enabled: true };
      const head = await tx.webchatWidget.findFirst({
        where,
        select: { iconMime: true, iconUpdatedAt: true },
      });
      if (!head?.iconMime || !head.iconUpdatedAt) return null;
      // bytes: null tells the caller the copy it already holds is current
      if (isCached(head.iconUpdatedAt))
        return { bytes: null, mime: head.iconMime, updatedAt: head.iconUpdatedAt };
      const row = await tx.webchatWidget.findFirst({
        where,
        select: { icon: true, iconMime: true, iconUpdatedAt: true },
      });
      if (!row?.icon || !row.iconMime || !row.iconUpdatedAt) return null;
      return { bytes: row.icon, mime: row.iconMime, updatedAt: row.iconUpdatedAt };
    });
  }

  /** A widget a visitor may use: switched on, with a queue, of a tenant that is in service. */
  private async enabledWidget(tx: Tx, tenantId: string, widgetId: string) {
    if (!(await tenantInService(tx, tenantId))) throw new WebchatError('WEBCHAT_DISABLED');
    const widget = await tx.webchatWidget.findFirst({
      where: { tenantId, id: widgetId, enabled: true },
    });
    if (!widget?.queueId) throw new WebchatError('WEBCHAT_DISABLED');
    return { ...widget, queueId: widget.queueId };
  }

  async bootstrap(tenantValue: string, widgetValue: string) {
    const tenantId = webchatUuid(tenantValue);
    const widgetId = webchatUuid(widgetValue);
    return this.tenant(tenantId, async (tx) => {
      const widget = await this.enabledWidget(tx, tenantId, widgetId);
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      return {
        tenantName: tenant?.name ?? '',
        greeting: { th: widget.greetingTh, en: widget.greetingEn },
        iconUpdatedAt: iconView(widget).iconUpdatedAt,
        idleTimeoutSec: widget.idleTimeoutSec,
        staffed: await this.widgetAnswers(tx, tenantId, widgetId, widget.queueId),
      };
    });
  }

  async startSession(
    tenantValue: string,
    widgetValue: string,
    input: { origin: string; locale: unknown },
  ) {
    const tenantId = webchatUuid(tenantValue);
    const widgetId = webchatUuid(widgetValue);
    const locale = input.locale === 'en' ? 'en' : 'th';
    const sessionId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const visitorLabel = randomBytes(2).toString('hex').toUpperCase();
    await this.tenant(tenantId, async (tx) => {
      await this.enabledWidget(tx, tenantId, widgetId);
      const conversation = await tx.conversation.create({
        data: {
          tenantId,
          channel: 'WEBCHAT',
          channelAccountId: widgetId,
          externalThreadId: sessionId,
          state: 'IDLE',
        },
        select: { id: true },
      });
      await tx.webchatSession.create({
        data: {
          tenantId,
          id: sessionId,
          widgetId,
          conversationId: conversation.id,
          tokenHash: digest(secret).toString('hex'),
          origin: input.origin.slice(0, 255),
          visitorLabel,
          locale,
          lastSeenAt: this.now(),
        },
      });
    });
    return { sessionId, token: secret, visitorLabel };
  }

  private async session(tx: Tx, tenantId: string, sessionId: string, token: unknown) {
    const session = await tx.webchatSession.findFirst({ where: { tenantId, id: sessionId } });
    const expected = session ? Buffer.from(session.tokenHash, 'hex') : Buffer.alloc(32);
    const supplied = digest(typeof token === 'string' ? token : '');
    // compare even when the session is unknown, so a miss takes the same time as a wrong secret
    const matches = expected.length === supplied.length && timingSafeEqual(expected, supplied);
    if (!session || !matches) throw new WebchatError('SESSION_INVALID');
    return session;
  }

  private async visitorState(
    tx: Tx,
    session: {
      tenantId: string;
      widgetId: string;
      conversationId: string;
      interactionId: string | null;
      endReason: string | null;
    },
    after: Date | undefined,
  ): Promise<WebchatVisitorState> {
    const { tenantId } = session;
    const interaction = session.interactionId
      ? await tx.interaction.findFirst({
          where: { tenantId, id: session.interactionId },
          select: { state: true, queueId: true },
        })
      : null;
    const status: WebchatVisitorStatus = session.endReason
      ? 'ENDED'
      : !interaction
        ? 'NEW'
        : interaction.state === 'ACTIVE'
          ? 'ACTIVE'
          : interaction.state === 'QUEUED' && !interaction.queueId
            ? 'BOT'
            : interaction.state === 'QUEUED' || interaction.state === 'ASSIGNED'
              ? 'WAITING'
              : 'ENDED';
    let staffed = true;
    if (status === 'NEW') {
      const widget = await tx.webchatWidget.findFirst({
        where: { tenantId, id: session.widgetId, enabled: true },
        select: { queueId: true },
      });
      staffed = widget?.queueId
        ? await this.widgetAnswers(tx, tenantId, session.widgetId, widget.queueId)
        : false;
    }
    const rows = await tx.message.findMany({
      where: {
        tenantId,
        conversationId: session.conversationId,
        ...(after ? { createdAt: { gt: after } } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: MESSAGE_SELECT,
      take: WEBCHAT_MAX_MESSAGES + 20,
    });
    const messages = rows.map(messageView);
    const cursor = messages.at(-1)?.at ?? after?.toISOString() ?? null;
    return {
      status,
      endReason: (session.endReason as WebchatEndReason | null) ?? null,
      staffed,
      messages,
      cursor,
      version: `${status}:${cursor ?? ''}`,
    };
  }

  /**
   * The visitor's view of the chat. With `known` equal to the current version the call waits for a
   * change (long poll) for up to `waitMs`, then answers whatever is current.
   */
  async sessionState(
    tenantValue: string,
    sessionValue: string,
    token: unknown,
    query: { after?: unknown; known?: unknown; waitMs?: number; signal?: AbortSignal } = {},
  ): Promise<WebchatVisitorState> {
    const tenantId = webchatUuid(tenantValue);
    const sessionId = webchatUuid(sessionValue, 'SESSION_INVALID');
    const after = cursorDate(query.after);
    const read = () =>
      this.tenant(tenantId, async (tx) => {
        const session = await this.session(tx, tenantId, sessionId, token);
        const now = this.now();
        if (!session.endReason && now.getTime() - session.lastSeenAt.getTime() > SEEN_REFRESH_MS)
          await tx.webchatSession.update({
            where: { tenantId_id: { tenantId, id: sessionId } },
            data: { lastSeenAt: now },
          });
        return this.visitorState(tx, session, after);
      });
    if (!query.waitMs) return read();
    // Wait first, then read: a change committed between the read and the wait still wakes this poll.
    const stop = new AbortController();
    query.signal?.addEventListener('abort', () => stop.abort(), { once: true });
    const changed = this.hub.waitForSession(tenantId, sessionId, query.waitMs, stop.signal);
    let first: WebchatVisitorState;
    try {
      first = await read();
    } catch (error) {
      stop.abort();
      throw error;
    }
    if (first.version !== query.known || first.status === 'ENDED') {
      stop.abort();
      return first;
    }
    return (await changed) ? read() : first;
  }

  private append(tx: Tx, input: ChatAppendInput) {
    return appendChatMessage(tx, input);
  }

  async visitorSend(tenantValue: string, sessionValue: string, token: unknown, body: unknown) {
    const tenantId = webchatUuid(tenantValue);
    const sessionId = webchatUuid(sessionValue, 'SESSION_INVALID');
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const clientMessageId = webchatUuid(input.clientMessageId, 'VALIDATION_FAILED');
    const text = webchatText(input.text);
    // #1201 the quick reply the visitor tapped; the text is its label, so a reader without flows still
    // shows what they chose
    const quickReplyId =
      typeof input.quickReplyId === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(input.quickReplyId)
        ? input.quickReplyId
        : undefined;
    const now = this.now();
    const result = await this.tenant(tenantId, async (tx) => {
      await this.session(tx, tenantId, sessionId, token);
      // One writer per session: two first messages sent together must open a single chat.
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM webchat_sessions WHERE tenant_id = ${tenantId}::uuid AND id = ${sessionId}::uuid
        FOR NO KEY UPDATE`);
      const session = await tx.webchatSession.findFirstOrThrow({
        where: { tenantId, id: sessionId },
      });
      // A retry of a message that was stored (its answer was lost) succeeds even if the chat ended since.
      const repeated = await tx.message.findFirst({
        where: {
          tenantId,
          channelAccountId: session.widgetId,
          providerMessageId: `${sessionId}:${clientMessageId}`,
        },
        select: MESSAGE_SELECT,
      });
      if (repeated)
        return { message: messageView(repeated), agentId: null, opened: false, flow: null };
      if (session.endReason) throw new WebchatError('CHAT_ENDED');
      let interactionId = session.interactionId;
      let agentId: string | null = null;
      let opened = false;
      let bound = null;
      if (!interactionId) {
        const widget = await this.enabledWidget(tx, tenantId, session.widgetId);
        bound = this.flows
          ? await this.flows.boundFlow(tx, tenantId, 'WEBCHAT_WIDGET', session.widgetId)
          : null;
        // a chat that enters a flow is answered by the flow first: no Agent needs to be online yet, and it
        // does not wait in the queue until the flow hands it over
        if (!bound) {
          if (!(await isWebchatQueueStaffed(tx, tenantId, widget.queueId)))
            throw new WebchatError('NO_AGENT_ONLINE');
          const waiting = await tx.interaction.count({
            where: {
              tenantId,
              channel: 'WEBCHAT',
              queueId: widget.queueId,
              state: { in: ['QUEUED', 'ASSIGNED'] },
            },
          });
          if (waiting >= WEBCHAT_MAX_WAITING) throw new WebchatError('QUEUE_FULL');
        }
        interactionId = await createWebchatInteraction(tx, {
          tenantId,
          queueId: bound ? null : widget.queueId,
          conversationId: session.conversationId,
          sessionId,
          widgetId: session.widgetId,
          visitorLabel: session.visitorLabel,
          now,
        });
        await tx.webchatSession.update({
          where: { tenantId_id: { tenantId, id: sessionId } },
          data: { interactionId, lastSeenAt: now },
        });
        opened = true;
      } else {
        const interaction = await tx.interaction.findFirst({
          where: { tenantId, id: interactionId },
          select: { state: true, agentId: true },
        });
        if (!interaction || !['QUEUED', 'ASSIGNED', 'ACTIVE'].includes(interaction.state))
          throw new WebchatError('CHAT_ENDED');
        agentId = interaction.agentId;
      }
      const appended = await this.append(tx, {
        tenantId,
        conversationId: session.conversationId,
        channelAccountId: session.widgetId,
        interactionId,
        sender: 'CONTACT',
        body: text,
        providerMessageId: `${sessionId}:${clientMessageId}`,
        now,
      });
      let flow: FlowHostOutcome | null = null;
      if (bound && this.flows)
        // the first message opens the chat; the flow greets and asks, it is not taken as an answer
        flow = await this.flows.start(
          tx,
          {
            tenantId,
            interactionId,
            channel: 'WEBCHAT',
            entryKind: 'WEBCHAT_WIDGET',
            entryId: session.widgetId,
            language: session.locale === 'en' ? 'en' : 'th',
            customerName: null,
          },
          bound,
        );
      else if (!opened && this.flows)
        flow = await this.flows.input(tx, tenantId, interactionId, {
          inputId: appended.message.id,
          text,
          ...(quickReplyId ? { optionId: quickReplyId } : {}),
        });
      return { message: appended.message, agentId, opened, flow };
    });
    this.hub.publish({
      tenantId,
      sessionIds: [sessionId],
      agentIds: result.agentId ? [result.agentId] : [],
    });
    if (result.opened || result.flow?.queued) this.kick(tenantId);
    return { message: result.message };
  }

  async visitorEnd(tenantValue: string, sessionValue: string, token: unknown) {
    const tenantId = webchatUuid(tenantValue);
    const sessionId = webchatUuid(sessionValue, 'SESSION_INVALID');
    const notice = await this.tenant(tenantId, async (tx) => {
      const session = await this.session(tx, tenantId, sessionId, token);
      if (session.endReason) return null;
      if (!session.interactionId) {
        // nothing was ever sent: just close the session so the widget starts a fresh one
        await tx.webchatSession.update({
          where: { tenantId_id: { tenantId, id: sessionId } },
          data: { endReason: 'CUSTOMER_ENDED', endedAt: this.now() },
        });
        return { tenantId, sessionIds: [sessionId] } satisfies WebchatNotice;
      }
      return this.end(tx, tenantId, session.interactionId, 'CUSTOMER_ENDED');
    });
    if (notice) this.hub.publish(notice);
    return { status: 'ENDED' as const };
  }

  /** Starts a round for the tenant now instead of waiting for the next background one (a new chat). */
  kick(tenantId: string): void {
    this.activeTenants.add(tenantId);
    const kick = this.tick(tenantId).catch((error: unknown) =>
      this.log({ event: 'webchat.round_failed', tenantId, ...errorFields(error) }),
    );
    this.kicks.add(kick);
    void kick.finally(() => this.kicks.delete(kick));
  }

  /**
   * #1331 an answer from outside for a chat in a flow (a bot's reply, an outside call's result). Taken
   * under the work's entry lock like a customer message; `claim` marks the request done in the same
   * transaction and nothing is given to the flow when another worker already answered it.
   */
  async deliverFlowAnswer(
    tenantId: string,
    interactionId: string,
    answer: Parameters<FlowChatHost['external']>[3],
    claim: (tx: Tx) => Promise<boolean>,
  ): Promise<void> {
    const flows = this.flows;
    const result = await this.tenant(tenantId, async (tx) => {
      await lockFlowEntry(tx, tenantId, interactionId);
      if (!(await claim(tx)) || !flows) return null;
      const outcome = await flows.external(tx, tenantId, interactionId, answer);
      const session = await tx.webchatSession.findFirst({
        where: { tenantId, interactionId },
        select: { id: true },
      });
      return { outcome, sessionId: session?.id ?? null };
    });
    if (!result?.outcome) return;
    if (result.sessionId) this.hub.publish({ tenantId, sessionIds: [result.sessionId] });
    // a bot's answer on LINE is a message for the LINE worker to send
    for (const listener of this.outboxListeners) listener(tenantId);
    if (result.outcome.queued) this.kick(tenantId);
  }

  /** #1054 called after an Agent's LINE message is stored, so a worker sends it at once */
  onOutbox(listener: (tenantId: string) => void): void {
    this.outboxListeners.add(listener);
  }

  /** Ends the chat and writes everything that goes with it. Null when it had already ended. */
  private async end(
    tx: Tx,
    tenantId: string,
    interactionId: string,
    reason: WebchatEndReason,
    stillDue?: (state: string) => Promise<boolean>,
  ): Promise<WebchatNotice | null> {
    const now = this.now();
    // #1201 a chat in a flow: the entry lock first, as every writer of it takes it, then the run
    let run = null;
    if (this.flows && (await hasOpenFlowRun(tx, tenantId, interactionId))) {
      await lockFlowEntry(tx, tenantId, interactionId);
      run = await this.flows.lockOpenRun(tx, tenantId, interactionId);
    }
    const ended = await endWebchat(tx, { tenantId, interactionId, reason, now, stillDue });
    if (!ended) return null;
    if (run && this.flows) await this.flows.abandon(tx, tenantId, run);
    const agentIds = ended.agentId ? [ended.agentId] : [];
    const sessionIds = await recordChatEnd(tx, tenantId, interactionId, reason, now);
    return { tenantId, sessionIds, agentIds };
  }

  // ───────────────────────────── Agent ─────────────────────────────

  private async agent(tx: Tx, actor: Actor) {
    if (!(await findActiveAgent(tx, actor))) throw new WebchatError('FORBIDDEN');
  }

  /** The chats in the Agent's hands: offers, active chats and chats waiting for their result. */
  async agentChats(actor: Actor): Promise<{ maxChatsPerAgent: number; chats: WebchatAgentChat[] }> {
    const { tenantId } = actor;
    return this.tenant(tenantId, async (tx) => {
      await this.agent(tx, actor);
      const interactions = await tx.interaction.findMany({
        where: {
          tenantId,
          agentId: actor.userId,
          channel: { in: [...this.channels] },
          state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] },
        },
        select: {
          id: true,
          channel: true,
          state: true,
          queuedAt: true,
          offerExpiresAt: true,
          answeredAt: true,
          endedAt: true,
          conversationId: true,
          metadata: true,
          queue: { select: { name: true } },
          conversation: { select: { lastCustomerMessageAt: true, lastAgentMessageAt: true } },
        },
        orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
      });
      const ids = interactions.map((row) => row.id);
      const sessions = await tx.webchatSession.findMany({
        where: { tenantId, interactionId: { in: ids } },
      });
      const lineUsers = await tx.lineChatUser.findMany({
        where: {
          tenantId,
          conversationId: {
            in: interactions.flatMap((row) =>
              row.channel === 'LINE' && row.conversationId ? [row.conversationId] : [],
            ),
          },
        },
        select: { conversationId: true, displayName: true, lineUserId: true, channelId: true },
      });
      const lineEndReasons = await chatEndReasons(
        tx,
        tenantId,
        interactions.flatMap((row) => (row.channel === 'LINE' ? [row.id] : [])),
      );
      // each chat belongs to its own widget or Official Account (#1095)
      const widgets = new Map(
        (
          await tx.webchatWidget.findMany({
            where: { tenantId, id: { in: [...new Set(sessions.map((row) => row.widgetId))] } },
            select: {
              id: true,
              displayName: true,
              iconMime: true,
              iconUpdatedAt: true,
              idleTimeoutSec: true,
            },
          })
        ).map((row) => [row.id, row]),
      );
      const lineChannels = new Map(
        (
          await tx.lineChannel.findMany({
            where: { tenantId, id: { in: [...new Set(lineUsers.map((row) => row.channelId))] } },
            select: {
              id: true,
              displayName: true,
              iconMime: true,
              iconUpdatedAt: true,
              botName: true,
              idleTimeoutSec: true,
            },
          })
        ).map((row) => [row.id, row]),
      );
      const maxChatsPerAgent = await readTenantMaxChatsPerAgent(tx, tenantId);
      const now = this.now().getTime();
      const chats: WebchatAgentChat[] = [];
      for (const interaction of interactions) {
        if (!interaction.conversationId) continue;
        const line = interaction.channel === 'LINE';
        const session = line
          ? undefined
          : sessions.find((row) => row.interactionId === interaction.id);
        const lineUser = line
          ? lineUsers.find((row) => row.conversationId === interaction.conversationId)
          : undefined;
        if (!session && !lineUser) continue;
        const where = { tenantId, interactionId: interaction.id };
        const [last, visitorMessageCount] = await Promise.all([
          tx.message.findFirst({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: MESSAGE_SELECT,
          }),
          tx.message.count({ where: { ...where, senderType: 'CONTACT' } }),
        ]);
        const widget = session ? widgets.get(session.widgetId) : undefined;
        const lineChannel = lineUser ? lineChannels.get(lineUser.channelId) : undefined;
        const idleTimeoutSec = line
          ? (lineChannel?.idleTimeoutSec ?? 1800)
          : (widget?.idleTimeoutSec ?? 600);
        chats.push({
          interactionId: interaction.id,
          channel: line ? 'LINE' : 'WEBCHAT',
          state: interaction.state as WebchatAgentChat['state'],
          visitorLabel: session?.visitorLabel ?? lineLabel(lineUser!),
          origin: session?.origin ?? (lineChannel?.botName || 'LINE'),
          channelId: (line ? lineUser?.channelId : session?.widgetId) ?? null,
          channelName:
            (line ? lineChannel?.displayName : widget?.displayName) ?? (line ? 'LINE' : 'Web Chat'),
          channelHasIcon: ((line ? lineChannel?.iconMime : widget?.iconMime) ?? null) !== null,
          channelIconUpdatedAt: channelIconVersion(line ? lineChannel : widget),
          queueName: interaction.queue?.name ?? null,
          queuedAt: interaction.queuedAt.toISOString(),
          offerExpiresAt: interaction.offerExpiresAt?.toISOString() ?? null,
          answeredAt: interaction.answeredAt?.toISOString() ?? null,
          endedAt: interaction.endedAt?.toISOString() ?? null,
          endReason: session
            ? ((session.endReason as WebchatEndReason | null) ?? null)
            : (lineEndReasons.get(interaction.id) ?? null),
          visitorOnline: session
            ? !session.endReason && now - session.lastSeenAt.getTime() < WEBCHAT_VISITOR_GONE_MS
            : null,
          idleClosesAt:
            interaction.state === 'ACTIVE'
              ? (webchatIdleDeadline({
                  lastCustomerMessageAt: interaction.conversation?.lastCustomerMessageAt ?? null,
                  lastAgentMessageAt: interaction.conversation?.lastAgentMessageAt ?? null,
                  idleTimeoutSec,
                })?.toISOString() ?? null)
              : null,
          lastMessage: last ? messageView(last) : null,
          visitorMessageCount,
          flowData: flowDataOf(interaction.metadata),
          flowHandoff: flowHandoffOf(interaction.metadata),
        });
      }
      return { maxChatsPerAgent, chats };
    });
  }

  private async ownedChat(tx: Tx, actor: Actor, interactionId: string, states: string[]) {
    const interaction = await tx.interaction.findFirst({
      where: {
        tenantId: actor.tenantId,
        id: interactionId,
        agentId: actor.userId,
        channel: { in: [...this.channels] },
      },
      select: {
        id: true,
        state: true,
        channel: true,
        conversation: { select: { id: true, channelAccountId: true } },
      },
    });
    // another Agent's chat, another tenant's and a missing one all answer the same
    if (!interaction?.conversation) throw new WebchatError('NOT_FOUND');
    if (!states.includes(interaction.state)) throw new WebchatError('CHAT_NOT_ACTIVE');
    const session =
      interaction.channel === 'WEBCHAT'
        ? await tx.webchatSession.findFirst({ where: { tenantId: actor.tenantId, interactionId } })
        : null;
    if (interaction.channel === 'WEBCHAT' && !session) throw new WebchatError('NOT_FOUND');
    return {
      interaction,
      line: interaction.channel === 'LINE',
      sessionIds: session ? [session.id] : [],
      conversationId: interaction.conversation.id,
      channelAccountId: interaction.conversation.channelAccountId,
    };
  }

  async agentMessages(actor: Actor, interactionValue: string, afterValue?: unknown) {
    const interactionId = webchatUuid(interactionValue);
    const after = cursorDate(afterValue);
    return this.tenant(actor.tenantId, async (tx) => {
      await this.agent(tx, actor);
      await this.ownedChat(tx, actor, interactionId, ['ACTIVE', 'WRAPUP']);
      // only this piece of work: a LINE conversation goes on across many (ADR-023)
      const rows = await tx.message.findMany({
        where: {
          tenantId: actor.tenantId,
          interactionId,
          ...(after ? { createdAt: { gt: after } } : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: MESSAGE_SELECT,
        take: WEBCHAT_MAX_MESSAGES + 20,
      });
      const messages = rows.map(messageView);
      return { messages, cursor: messages.at(-1)?.at ?? after?.toISOString() ?? null };
    });
  }

  /**
   * #1054 the delivery state of the Agent's LINE messages that changed after it was first read: a
   * message the Agent sees as sending turns sent or failed without a new message after the cursor.
   */
  async agentDeliveries(actor: Actor, interactionValue: string) {
    const interactionId = webchatUuid(interactionValue);
    return this.tenant(actor.tenantId, async (tx) => {
      await this.agent(tx, actor);
      await this.ownedChat(tx, actor, interactionId, ['ACTIVE', 'WRAPUP']);
      const rows = await tx.message.findMany({
        where: { tenantId: actor.tenantId, interactionId, senderType: 'AGENT' },
        select: { id: true, status: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: WEBCHAT_MAX_MESSAGES + 20,
      });
      return {
        deliveries: rows.map((row) => ({
          id: row.id,
          delivery:
            row.status === 'FAILED'
              ? ('FAILED' as const)
              : row.status === 'QUEUED' || row.status === 'SENDING'
                ? ('SENDING' as const)
                : ('SENT' as const),
        })),
      };
    });
  }

  async agentAccept(actor: Actor, interactionValue: string) {
    const interactionId = webchatUuid(interactionValue);
    const { tenantId } = actor;
    const now = this.now();
    const sessionIds = await this.tenant(tenantId, async (tx) => {
      await this.agent(tx, actor);
      const result = await acceptWebchatOffer(tx, {
        tenantId,
        interactionId,
        agentId: actor.userId,
        now,
      });
      if (result === 'OFFER_GONE') throw new WebchatError('OFFER_GONE');
      const owned = await this.ownedChat(tx, actor, interactionId, ['ACTIVE']);
      if (result === 'ACCEPTED')
        await this.append(tx, {
          tenantId,
          conversationId: owned.conversationId,
          channelAccountId: owned.channelAccountId,
          interactionId,
          sender: 'SYSTEM',
          body: 'AGENT_JOINED',
          event: true,
          now,
        });
      return owned.sessionIds;
    });
    this.hub.publish({ tenantId, sessionIds, agentIds: [actor.userId] });
    return { interactionId, state: 'ACTIVE' as const };
  }

  async agentSend(actor: Actor, interactionValue: string, body: unknown) {
    const interactionId = webchatUuid(interactionValue);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const commandId = webchatUuid(input.commandId, 'VALIDATION_FAILED');
    const text = webchatText(input.text);
    const { tenantId } = actor;
    const result = await this.tenant(tenantId, async (tx) => {
      await this.agent(tx, actor);
      // A retry of a message that was stored (its answer was lost) succeeds even if the chat ended since.
      const owned = await this.ownedChat(tx, actor, interactionId, ['ACTIVE', 'WRAPUP']);
      const repeated = await tx.message.findFirst({
        where: { tenantId, clientToken: commandId, conversationId: owned.conversationId },
        select: MESSAGE_SELECT,
      });
      if (repeated) {
        if (repeated.body !== text) throw new WebchatError('COMMAND_ID_REUSED');
        return { message: messageView(repeated), owned, stored: false };
      }
      const appended = await this.append(tx, {
        tenantId,
        conversationId: owned.conversationId,
        channelAccountId: owned.channelAccountId,
        interactionId,
        sender: 'AGENT',
        body: text,
        clientToken: commandId,
        outbox: owned.line,
        now: this.now(),
      });
      // The chat may have ended while this waited for the conversation; an ended chat takes no new message.
      const current = await tx.interaction.findFirst({
        where: { tenantId, id: interactionId },
        select: { state: true },
      });
      if (current?.state !== 'ACTIVE' && !appended.repeated)
        throw new WebchatError('CHAT_NOT_ACTIVE');
      return { message: appended.message, owned, stored: !appended.repeated };
    });
    this.hub.publish({ tenantId, sessionIds: result.owned.sessionIds, agentIds: [actor.userId] });
    if (result.owned.line && result.stored)
      for (const listener of this.outboxListeners) listener(tenantId);
    return { message: result.message };
  }

  async agentEnd(actor: Actor, interactionValue: string) {
    const interactionId = webchatUuid(interactionValue);
    const { tenantId } = actor;
    const notice = await this.tenant(tenantId, async (tx) => {
      await this.agent(tx, actor);
      // ending twice is fine: the second call finds the chat already in wrap-up
      await this.ownedChat(tx, actor, interactionId, ['ACTIVE', 'WRAPUP']);
      return this.end(tx, tenantId, interactionId, 'AGENT_ENDED');
    });
    if (notice) this.hub.publish(notice);
    return { interactionId, state: 'WRAPUP' as const };
  }

  // ───────────────────────────── background round ─────────────────────────────

  /** Finds the tenants that have open chats. Run at start and now and then, e.g. after a restart. */
  async discover(): Promise<void> {
    const tenants = await this.database.tenant.findMany({
      where: { lifecycleStatus: 'ACTIVE' },
      select: { id: true },
    });
    for (const { id } of tenants) {
      const open = await this.tenant(id, (tx) =>
        tx.interaction.count({
          where: {
            tenantId: id,
            channel: { in: [...this.channels] },
            state: { in: ['QUEUED', 'ASSIGNED', 'ACTIVE'] },
          },
        }),
      );
      if (open > 0) this.activeTenants.add(id);
      // #1201 flow runs are kept for 30 days after they ended
      if (this.flows)
        await this.tenant(id, (tx) => purgeEndedRuns(tx, id, this.now())).catch((error: unknown) =>
          this.log({ event: 'flow.purge_failed', tenantId: id, ...errorFields(error) }),
        );
    }
  }

  /** Resolves when the rounds started by new chats have finished (tests, shutdown). */
  async settled(): Promise<void> {
    await Promise.all([...this.kicks]);
  }

  async tickAll(): Promise<void> {
    for (const tenantId of [...this.activeTenants]) {
      // one tenant's failure must not stop the round for the others
      try {
        const open = await this.tick(tenantId);
        if (!open) this.activeTenants.delete(tenantId);
      } catch (error) {
        this.log({ event: 'webchat.round_failed', tenantId, ...errorFields(error) });
      }
    }
  }

  /** Whether the visitor has stopped asking for this long, read again under the caller's lock. */
  private async visitorGone(tx: Tx, tenantId: string, interactionId: string, ms: number) {
    const session = await tx.webchatSession.findFirst({
      where: { tenantId, interactionId },
      select: { lastSeenAt: true },
    });
    return !!session && this.now().getTime() - session.lastSeenAt.getTime() > ms;
  }

  /** Whether an active chat is past its silence deadline, read again under the caller's lock. */
  private async silencePassed(tx: Tx, tenantId: string, interactionId: string, idleSec: number) {
    const interaction = await tx.interaction.findFirst({
      where: { tenantId, id: interactionId },
      select: {
        conversation: { select: { lastCustomerMessageAt: true, lastAgentMessageAt: true } },
      },
    });
    const deadline = webchatIdleDeadline({
      lastCustomerMessageAt: interaction?.conversation?.lastCustomerMessageAt ?? null,
      lastAgentMessageAt: interaction?.conversation?.lastAgentMessageAt ?? null,
      idleTimeoutSec: idleSec,
    });
    return !!deadline && deadline <= this.now();
  }

  /** #1201 delivers the timeouts of flow prompts that are due; each under the work's entry lock. */
  private async flowTimers(tenantId: string, notices: WebchatNotice[]) {
    const flows = this.flows!;
    const due = await this.tenant(tenantId, (tx) => flows.due(tx, tenantId));
    for (const run of due) {
      try {
        const result = await this.tenant(tenantId, async (tx) => {
          await flows.lockEntry(tx, tenantId, run.interactionId);
          const outcome = await flows.timer(tx, tenantId, run.interactionId);
          const session = await tx.webchatSession.findFirst({
            where: { tenantId, interactionId: run.interactionId },
            select: { id: true },
          });
          return { outcome, sessionId: session?.id ?? null };
        });
        if (result.sessionId) notices.push({ tenantId, sessionIds: [result.sessionId] });
        // a LINE prompt that timed out may have written a message for the worker to send
        if (result.outcome) for (const listener of this.outboxListeners) listener(tenantId);
      } catch (error) {
        // one run's failure must not stop the others; a run that cannot go on is handed to the entry
        // point's queue so it neither strands the customer nor fails again every second
        this.log({ event: 'flow.timer_failed', tenantId, runId: run.id, ...errorFields(error) });
        await this.tenant(tenantId, async (tx) => {
          await lockFlowEntry(tx, tenantId, run.interactionId);
          await releaseFlowRun(tx, tenantId, run.interactionId, 'TIMER_FAILED', this.now());
        }).catch((released: unknown) =>
          this.log({
            event: 'flow.release_failed',
            tenantId,
            runId: run.id,
            ...errorFields(released),
          }),
        );
      }
    }
  }

  /**
   * #1201 flows are switched off on this deployment: chats still waiting in a flow go to their entry point's
   * own queue, so none is left without anyone to answer it.
   */
  private async releaseFlowRuns(tenantId: string) {
    const open = await this.tenant(tenantId, (tx) => openFlowRuns(tx, tenantId));
    for (const interactionId of open) {
      try {
        await this.tenant(tenantId, async (tx) => {
          await lockFlowEntry(tx, tenantId, interactionId);
          await releaseFlowRun(tx, tenantId, interactionId, 'FLOWS_OFF', this.now());
        });
      } catch (error) {
        this.log({ event: 'flow.release_failed', tenantId, interactionId, ...errorFields(error) });
      }
    }
  }

  /** One round for a tenant. Returns whether it still has chats that are queued, offered or active. */
  async tick(tenantId: string): Promise<boolean> {
    const now = this.now();
    const notices: WebchatNotice[] = [];
    const orphaned = await this.tenant(tenantId, (tx) =>
      closeOrphanWebchatOffers(tx, tenantId, now),
    );
    if (orphaned.length) notices.push({ tenantId, agentIds: orphaned });
    if (this.flows) await this.flowTimers(tenantId, notices);
    else await this.releaseFlowRuns(tenantId);

    const snapshot = await this.tenant(tenantId, async (tx) => {
      const open = await tx.interaction.findMany({
        where: {
          tenantId,
          channel: { in: [...this.channels] },
          state: { in: ['QUEUED', 'ASSIGNED', 'ACTIVE'] },
        },
        select: {
          id: true,
          channel: true,
          state: true,
          agentId: true,
          offerExpiresAt: true,
          conversation: {
            select: {
              channelAccountId: true,
              lastCustomerMessageAt: true,
              lastAgentMessageAt: true,
            },
          },
        },
        orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
      });
      const sessions = await tx.webchatSession.findMany({
        where: { tenantId, interactionId: { in: open.map((row) => row.id) } },
        select: { id: true, interactionId: true, widgetId: true, lastSeenAt: true },
      });
      // the silence timeout is each widget's or Official Account's own (#1095); a LINE conversation's
      // channel account is the id of its channel
      const widgetIdle = new Map(
        (
          await tx.webchatWidget.findMany({
            where: { tenantId, id: { in: [...new Set(sessions.map((row) => row.widgetId))] } },
            select: { id: true, idleTimeoutSec: true },
          })
        ).map((row) => [row.id, row.idleTimeoutSec]),
      );
      const lineIdleRows = await tx.lineChannel.findMany({
        where: { tenantId },
        select: { id: true, idleTimeoutSec: true },
      });
      const lineIdle = new Map(lineIdleRows.map((row) => [row.id, row.idleTimeoutSec]));
      const maxChatsPerAgent = await readTenantMaxChatsPerAgent(tx, tenantId);
      // an offered Agent who has since taken a call (the rare race with a voice router)
      const onCall = await tx.interaction.findMany({
        where: {
          tenantId,
          channel: { notIn: [...CHAT_CHANNELS] },
          state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] },
          agentId: {
            in: open.flatMap((row) =>
              row.state === 'ASSIGNED' && row.agentId ? [row.agentId] : [],
            ),
          },
        },
        select: { agentId: true },
      });
      return {
        open,
        sessions,
        widgetIdle,
        lineIdle,
        maxChatsPerAgent,
        onCall: new Set(onCall.map((row) => row.agentId)),
      };
    });

    // the chat limit is the Agent's, shared by every chat channel; a tenant setting holds it
    const maxChatsPerAgent = snapshot.maxChatsPerAgent;
    const queued: string[] = [];
    for (const chat of snapshot.open) {
      const line = chat.channel === 'LINE';
      const session = snapshot.sessions.find((row) => row.interactionId === chat.id);
      const waiting = chat.state === 'QUEUED' || chat.state === 'ASSIGNED';
      // a LINE customer has no page to leave: their chat waits in the queue until an Agent takes it
      if (
        !line &&
        waiting &&
        session &&
        now.getTime() - session.lastSeenAt.getTime() > WEBCHAT_VISITOR_GONE_MS
      ) {
        // an Agent may have taken the chat since the snapshot: leave it to them
        const notice = await this.tenant(tenantId, (tx) =>
          this.end(
            tx,
            tenantId,
            chat.id,
            'CUSTOMER_LEFT',
            async (state) =>
              (state === 'QUEUED' || state === 'ASSIGNED') &&
              (await this.visitorGone(tx, tenantId, chat.id, WEBCHAT_VISITOR_GONE_MS)),
          ),
        );
        if (notice) notices.push(notice);
        continue;
      }
      if (chat.state === 'ASSIGNED' && chat.agentId) {
        const agentId = chat.agentId;
        const due =
          !chat.offerExpiresAt || chat.offerExpiresAt <= now || snapshot.onCall.has(agentId);
        const released = due
          ? await this.tenant(tenantId, (tx) =>
              releaseWebchatOffer(tx, { tenantId, interactionId: chat.id, agentId, now }),
            )
          : null;
        if (released) {
          notices.push({ tenantId, agentIds: [released.agentId] });
          queued.push(chat.id);
        }
        continue;
      }
      if (chat.state === 'ACTIVE') {
        const idleSec = line
          ? (snapshot.lineIdle.get(chat.conversation?.channelAccountId ?? '') ?? 1800)
          : (snapshot.widgetIdle.get(session?.widgetId ?? '') ?? 600);
        const deadline = webchatIdleDeadline({
          lastCustomerMessageAt: chat.conversation?.lastCustomerMessageAt ?? null,
          lastAgentMessageAt: chat.conversation?.lastAgentMessageAt ?? null,
          idleTimeoutSec: idleSec,
        });
        if (deadline && deadline <= now) {
          // the customer may have written since the snapshot
          const notice = await this.tenant(tenantId, (tx) =>
            this.end(
              tx,
              tenantId,
              chat.id,
              'IDLE_TIMEOUT',
              async (state) =>
                state === 'ACTIVE' && (await this.silencePassed(tx, tenantId, chat.id, idleSec)),
            ),
          );
          if (notice) notices.push(notice);
        } else if (
          !line &&
          session &&
          now.getTime() - session.lastSeenAt.getTime() >
            Math.max(idleSec * 1000, WEBCHAT_VISITOR_GONE_MS)
        ) {
          // The customer closed the page and has not come back for the whole silence timeout. Without
          // this a chat whose last word was the customer's would stay open for ever (and hold the
          // Agent's slot) when both sides have gone.
          const notice = await this.tenant(tenantId, (tx) =>
            this.end(
              tx,
              tenantId,
              chat.id,
              'CUSTOMER_LEFT',
              async (state) =>
                state === 'ACTIVE' &&
                (await this.visitorGone(
                  tx,
                  tenantId,
                  chat.id,
                  Math.max(idleSec * 1000, WEBCHAT_VISITOR_GONE_MS),
                )),
            ),
          );
          if (notice) notices.push(notice);
        }
        continue;
      }
      if (chat.state === 'QUEUED') queued.push(chat.id);
    }

    for (const interactionId of queued) {
      const offer = await this.tenant(tenantId, (tx) =>
        offerQueuedWebchat(tx, { tenantId, interactionId, maxChatsPerAgent, now }),
      );
      if (offer) notices.push({ tenantId, agentIds: [offer.agentId] });
    }
    for (const notice of notices) this.hub.publish(notice);
    return snapshot.open.length > 0;
  }
}

/** #1054 how a LINE user is shown: their LINE name, or the end of their id before it is known */
export function lineLabel(user: { displayName: string; lineUserId: string }): string {
  return user.displayName || `LINE ${user.lineUserId.slice(-4).toUpperCase()}`;
}

const END_REASONS: readonly string[] = [
  'CUSTOMER_ENDED',
  'AGENT_ENDED',
  'IDLE_TIMEOUT',
  'CUSTOMER_LEFT',
  'FLOW_ENDED',
] satisfies WebchatEndReason[];

/** #1054 how chats without a web chat session (LINE) ended: the system line their end wrote */
export async function chatEndReasons(
  tx: Tx,
  tenantId: string,
  interactionIds: string[],
): Promise<Map<string, WebchatEndReason>> {
  if (interactionIds.length === 0) return new Map();
  const rows = await tx.message.findMany({
    where: {
      tenantId,
      interactionId: { in: interactionIds },
      contentType: WEBCHAT_EVENT_CONTENT_TYPE,
      body: { in: [...END_REASONS] },
    },
    select: { interactionId: true, body: true },
    orderBy: [{ createdAt: 'asc' }],
  });
  return new Map(
    rows.flatMap((row) =>
      row.interactionId ? [[row.interactionId, row.body as WebchatEndReason] as const] : [],
    ),
  );
}
