import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { AccountSecretBox } from './account-identity.js';
import type { LineChatClient } from './line-chat-client.js';
import {
  checkChannelLimit,
  chatLastSaved,
  chatQueueNames,
  chatQueueOptions,
  chatRoleOf,
  iconView,
  parseChannelName,
  validateChannelIcon,
  type ChannelIconView,
  type ChatActor,
} from './chat-channel-common.js';
import { WebchatError, webchatUuid } from './webchat-errors.js';

/**
 * #1054: the LINE Official Account settings of a tenant (Console; the Supervisor reads, the Admin saves).
 *
 * - #1095: a tenant has any number of Official Accounts, each with a name and an optional icon; the same
 *   LINE Channel ID may be added once per tenant. The singular `channel` calls stay for the Console that has
 *   not moved to the list yet: they work on the oldest channel, and the first save creates it.
 * - The channel secret and access token are sealed with the account secret key and bound to the tenant
 *   and channel; no answer ever carries them back, only whether they are set and their last characters.
 *   Leaving them out of a save keeps the stored ones.
 * - A new access token is checked with LINE before it is stored, which also tells which bot it belongs
 *   to (a webhook names that bot as `destination`). The call is made before the transaction.
 * - A channel can be enabled only with a queue, a secret and a token; the database checks the same rule.
 */

type Tx = Prisma.TransactionClient;
type Actor = ChatActor;

export const LINE_MAX_AUTO_REPLY = 500;

export interface LineChannelSettings {
  displayName: string;
  enabled: boolean;
  queueId: string | null;
  lineChannelId: string;
  autoReplyText: string;
  idleTimeoutSec: number;
}

export interface LineChannelView extends LineChannelSettings, ChannelIconView {
  /** null until the first save */
  id: string | null;
  revision: number;
  /** null until the first save */
  updatedAt: string | null;
  /** only in a list: the name of the queue, null when it is gone */
  queueName?: string | null;
  hasChannelSecret: boolean;
  hasAccessToken: boolean;
  channelSecretHint: string | null;
  accessTokenHint: string | null;
  botName: string;
  credentialsVerifiedAt: string | null;
  /** the path LINE must call; the client puts its own public origin in front of it */
  webhookPath: string | null;
}

export const LINE_CHANNEL_DEFAULTS: LineChannelSettings = Object.freeze({
  displayName: 'LINE',
  enabled: false,
  queueId: null,
  lineChannelId: '',
  autoReplyText: '',
  idleTimeoutSec: 1800,
});

const invalid = (field: string) => new WebchatError('VALIDATION_FAILED', { field });

/** the context a sealed value is bound to: moved to another row or tenant it cannot be opened */
export function lineSealContext(tenantId: string, channelId: string, kind: 'secret' | 'token') {
  return `line-channel:v1:${tenantId}:${channelId}:${kind}`;
}

export const lineWebhookPath = (tenantId: string, channelId: string) =>
  `/api/v1/line/webhook/${tenantId}/${channelId}`;

const hint = (value: string) => value.slice(-4);

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw invalid(field);
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (
    [...normalized].length > max ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f]/.test(normalized)
  )
    throw invalid(field);
  return normalized;
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw invalid(field);
  return value;
}

const KEYS = [
  'displayName',
  'enabled',
  'queueId',
  'lineChannelId',
  'channelSecret',
  'accessToken',
  'autoReplyText',
  'idleTimeoutSec',
];

export interface LineChannelInput {
  /** create only: the id the client chose, so a retried create finds the channel it already made */
  clientId?: string | undefined;
  expectedRevision: number;
  /** undefined only for the singular call, which keeps the name it has */
  settings: Omit<LineChannelSettings, 'displayName'> & { displayName?: string | undefined };
  /** undefined = keep the stored one */
  channelSecret?: string;
  accessToken?: string;
}

/** create: a new channel (no revision yet); update: a channel by id; legacy: the singular call (name optional) */
export type LineChannelInputMode = 'create' | 'update' | 'legacy';

export function parseLineChannelInput(
  body: unknown,
  mode: LineChannelInputMode = 'update',
): LineChannelInput {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new WebchatError('VALIDATION_FAILED');
  const input = body as Record<string, unknown>;
  const allowed = [...KEYS, ...(mode === 'create' ? ['id'] : ['expectedRevision'])];
  const unknownKey = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknownKey) throw invalid(unknownKey);
  if (typeof input.enabled !== 'boolean') throw invalid('enabled');
  const queueId = input.queueId === null ? null : webchatUuid(input.queueId, 'VALIDATION_FAILED');
  const lineChannelId = text(input.lineChannelId ?? '', 'lineChannelId', 32);
  if (lineChannelId && !/^\d{6,20}$/.test(lineChannelId)) throw invalid('lineChannelId');
  const idleTimeoutSec = integer(input.idleTimeoutSec, 'idleTimeoutSec', 60, 86_400);
  if (idleTimeoutSec % 60 !== 0) throw invalid('idleTimeoutSec');
  let channelSecret: string | undefined;
  if (input.channelSecret !== undefined) {
    // LINE shows the channel secret as 32 hexadecimal characters
    if (
      typeof input.channelSecret !== 'string' ||
      !/^[0-9a-f]{32}$/i.test(input.channelSecret.trim())
    )
      throw invalid('channelSecret');
    channelSecret = input.channelSecret.trim();
  }
  let accessToken: string | undefined;
  if (input.accessToken !== undefined) {
    if (
      typeof input.accessToken !== 'string' ||
      !/^[A-Za-z0-9+/=._-]{20,512}$/.test(input.accessToken.trim())
    )
      throw invalid('accessToken');
    accessToken = input.accessToken.trim();
  }
  if (input.enabled && !queueId) throw invalid('queueId');
  return {
    clientId:
      mode === 'create' && input.id !== undefined
        ? webchatUuid(input.id, 'VALIDATION_FAILED')
        : undefined,
    expectedRevision:
      mode === 'create' ? 0 : integer(input.expectedRevision, 'expectedRevision', 0, 2_147_483_647),
    settings: {
      displayName:
        mode === 'legacy' && input.displayName === undefined
          ? undefined
          : parseChannelName(input.displayName),
      enabled: input.enabled,
      queueId,
      lineChannelId,
      autoReplyText: text(input.autoReplyText ?? '', 'autoReplyText', LINE_MAX_AUTO_REPLY),
      idleTimeoutSec,
    },
    ...(channelSecret ? { channelSecret } : {}),
    ...(accessToken ? { accessToken } : {}),
  };
}

/** every column but the icon bytes and the sealed secrets, which no answer carries */
const CHANNEL_SELECT = {
  tenantId: true,
  id: true,
  displayName: true,
  iconMime: true,
  iconUpdatedAt: true,
  enabled: true,
  queueId: true,
  lineChannelId: true,
  botUserId: true,
  botName: true,
  channelSecretSealed: true,
  accessTokenSealed: true,
  channelSecretHint: true,
  accessTokenHint: true,
  credentialsVerifiedAt: true,
  autoReplyText: true,
  idleTimeoutSec: true,
  revision: true,
  updatedByUserId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.LineChannelSelect;
type LineChannelRow = Prisma.LineChannelGetPayload<{ select: typeof CHANNEL_SELECT }>;

const lockKey = (tenantId: string) => `dc:v1:line-channel:${tenantId}`;

function view(tenantId: string, row: LineChannelRow | null): LineChannelView {
  if (!row)
    return {
      id: null,
      revision: 0,
      ...LINE_CHANNEL_DEFAULTS,
      hasChannelSecret: false,
      hasAccessToken: false,
      channelSecretHint: null,
      accessTokenHint: null,
      botName: '',
      credentialsVerifiedAt: null,
      webhookPath: null,
      hasIcon: false,
      iconUpdatedAt: null,
      updatedAt: null,
    };
  return {
    id: row.id,
    revision: row.revision,
    updatedAt: row.updatedAt.toISOString(),
    displayName: row.displayName,
    enabled: row.enabled,
    queueId: row.queueId,
    lineChannelId: row.lineChannelId,
    autoReplyText: row.autoReplyText,
    idleTimeoutSec: row.idleTimeoutSec,
    hasChannelSecret: row.channelSecretSealed !== null,
    hasAccessToken: row.accessTokenSealed !== null,
    channelSecretHint: row.channelSecretHint,
    accessTokenHint: row.accessTokenHint,
    botName: row.botName,
    credentialsVerifiedAt: row.credentialsVerifiedAt?.toISOString() ?? null,
    webhookPath: lineWebhookPath(tenantId, row.id),
    ...iconView(row),
  };
}

async function detail(tx: Tx, actor: Actor, canEdit: boolean, row: LineChannelRow | null) {
  return {
    tenantId: actor.tenantId,
    canEdit,
    channel: view(actor.tenantId, row),
    lastSaved: await chatLastSaved(tx, actor.tenantId, row),
    queues: await chatQueueOptions(tx, actor.tenantId),
  };
}

async function oldest(tx: Tx, tenantId: string) {
  return tx.lineChannel.findFirst({
    where: { tenantId },
    select: CHANNEL_SELECT,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

async function byId(tx: Tx, tenantId: string, idValue: string) {
  const row = await tx.lineChannel.findFirst({
    where: { tenantId, id: webchatUuid(idValue) },
    select: CHANNEL_SELECT,
  });
  if (!row) throw new WebchatError('NOT_FOUND');
  return row;
}

/** every Official Account of the tenant, oldest first */
export async function listLineChannels(database: PrismaClient, actor: Actor) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const role = await chatRoleOf(tx, actor);
    const rows = await tx.lineChannel.findMany({
      where: { tenantId: actor.tenantId },
      select: CHANNEL_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const queueName = await chatQueueNames(
      tx,
      actor.tenantId,
      rows.map((row) => row.queueId),
    );
    return {
      tenantId: actor.tenantId,
      canEdit: role === 'ADMIN',
      channels: rows.map((row) => ({
        ...view(actor.tenantId, row),
        queueName: queueName(row.queueId),
      })),
      queues: await chatQueueOptions(tx, actor.tenantId),
    };
  });
}

export async function readLineChannelById(database: PrismaClient, actor: Actor, id: string) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const role = await chatRoleOf(tx, actor);
    return detail(tx, actor, role === 'ADMIN', await byId(tx, actor.tenantId, id));
  });
}

/** The oldest channel of the tenant, for the Console that still shows one; the defaults when there is none. */
export async function readLineChannel(database: PrismaClient, actor: Actor) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const role = await chatRoleOf(tx, actor);
    return detail(tx, actor, role === 'ADMIN', await oldest(tx, actor.tenantId));
  });
}

/** what the audit keeps of a channel: never a secret, only whether it is set and its hint */
function auditView(value: LineChannelView) {
  const { webhookPath: _path, updatedAt: _at, queueName: _queue, ...rest } = value;
  return rest;
}

export interface LineChannelDependencies {
  box: AccountSecretBox | null;
  client: LineChatClient;
}

/**
 * One save for all three entry points. `target` is the channel to change: undefined creates, 'oldest' is the
 * singular call (creating when there is none) and an id is a channel of the list.
 */
async function saveChannel(
  database: PrismaClient,
  dependencies: LineChannelDependencies,
  actor: Actor,
  target: { id: string } | 'oldest' | 'new',
  body: unknown,
  correlationId: string,
  onReplay?: () => void,
) {
  const input = parseLineChannelInput(
    body,
    target === 'new' ? 'create' : target === 'oldest' ? 'legacy' : 'update',
  );
  const { settings } = input;
  if ((input.channelSecret || input.accessToken) && !dependencies.box)
    throw new WebchatError('SECRET_STORE_UNAVAILABLE');
  // A create seen before is answered with the channel that exists, before LINE is asked about the secrets again.
  if (input.clientId) {
    const clientId = input.clientId;
    const replay = await withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
      if ((await chatRoleOf(tx, actor)) !== 'ADMIN') throw new WebchatError('FORBIDDEN');
      const existing = await tx.lineChannel.findFirst({
        where: { tenantId: actor.tenantId, id: clientId },
        select: CHANNEL_SELECT,
      });
      return existing ? detail(tx, actor, true, existing) : null;
    });
    if (replay) {
      onReplay?.();
      return replay;
    }
  }
  // Check a new token with LINE first; nothing is held open while LINE answers.
  const bot = input.accessToken ? await dependencies.client.botInfo(input.accessToken) : undefined;
  if (bot === 'UNAVAILABLE') throw new WebchatError('LINE_UNAVAILABLE');
  if (bot === null) throw new WebchatError('LINE_TOKEN_REJECTED', { field: 'accessToken' });
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if ((await chatRoleOf(tx, actor)) !== 'ADMIN') throw new WebchatError('FORBIDDEN');
    // One writer per tenant at a time, so two Admins saving together cannot both pass the revision check.
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    if (input.clientId) {
      // two retries together: the one that waited for the lock finds the channel the other made
      const existing = await tx.lineChannel.findFirst({
        where: { tenantId: actor.tenantId, id: input.clientId },
        select: CHANNEL_SELECT,
      });
      if (existing) {
        onReplay?.();
        return detail(tx, actor, true, existing);
      }
    }
    const current =
      target === 'new'
        ? null
        : target === 'oldest'
          ? await oldest(tx, actor.tenantId)
          : await byId(tx, actor.tenantId, target.id);
    if ((current?.revision ?? 0) !== input.expectedRevision)
      throw new WebchatError('REVISION_CONFLICT');
    if (settings.queueId) {
      const queue = await tx.queue.findFirst({
        where: { tenantId: actor.tenantId, id: settings.queueId, isActive: true },
        select: { id: true },
      });
      if (!queue) throw invalid('queueId');
    }
    if (!current)
      checkChannelLimit(await tx.lineChannel.count({ where: { tenantId: actor.tenantId } }));
    if (bot) {
      // the bot of a token is one Official Account, whatever Channel ID was typed
      const sameBot = await tx.lineChannel.findFirst({
        where: {
          tenantId: actor.tenantId,
          botUserId: bot.userId,
          ...(current ? { id: { not: current.id } } : {}),
        },
        select: { id: true },
      });
      if (sameBot) throw new WebchatError('DUPLICATE_LINE_CHANNEL', { field: 'accessToken' });
    }
    if (settings.lineChannelId) {
      // the same Official Account twice would only confuse: each row has its own webhook URL
      const same = await tx.lineChannel.findFirst({
        where: {
          tenantId: actor.tenantId,
          lineChannelId: settings.lineChannelId,
          ...(current ? { id: { not: current.id } } : {}),
        },
        select: { id: true },
      });
      if (same) throw new WebchatError('DUPLICATE_LINE_CHANNEL', { field: 'lineChannelId' });
    }
    const channelId = current?.id ?? input.clientId ?? randomUUID();
    const box = dependencies.box;
    const secrets: Prisma.LineChannelUncheckedUpdateInput = {
      ...(input.channelSecret && box
        ? {
            channelSecretSealed: box.seal(
              input.channelSecret,
              lineSealContext(actor.tenantId, channelId, 'secret'),
            ),
            // the secret is short: no part of it is kept outside the sealed value
            channelSecretHint: null,
          }
        : {}),
      ...(input.accessToken && box && bot
        ? {
            accessTokenSealed: box.seal(
              input.accessToken,
              lineSealContext(actor.tenantId, channelId, 'token'),
            ),
            accessTokenHint: hint(input.accessToken),
            botUserId: bot.userId,
            botName: bot.displayName,
            credentialsVerifiedAt: new Date(),
          }
        : {}),
    };
    const hasSecret = Boolean(input.channelSecret || current?.channelSecretSealed);
    const hasToken = Boolean(input.accessToken || current?.accessTokenSealed);
    if (settings.enabled && !hasSecret) throw invalid('channelSecret');
    if (settings.enabled && !hasToken) throw invalid('accessToken');
    const before = current ? view(actor.tenantId, current) : null;
    // the singular call may leave the name out: a new channel is named after its bot, an old one keeps its name
    const displayName =
      settings.displayName ??
      current?.displayName ??
      (bot?.displayName.trim().slice(0, 60) || LINE_CHANNEL_DEFAULTS.displayName);
    const data = { ...settings, displayName };
    const saved = current
      ? await tx.lineChannel.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: current.id } },
          data: {
            ...data,
            ...secrets,
            revision: current.revision + 1,
            updatedByUserId: actor.userId,
            updatedAt: new Date(),
          },
          select: CHANNEL_SELECT,
        })
      : await tx.lineChannel.create({
          data: {
            ...(secrets as Omit<Prisma.LineChannelUncheckedCreateInput, 'tenantId'>),
            ...data,
            tenantId: actor.tenantId,
            id: channelId,
            updatedByUserId: actor.userId,
          },
          select: CHANNEL_SELECT,
        });
    await audit(tx, actor, saved, before, current ? 'UPDATED' : 'CREATED', correlationId, {
      channelSecret: Boolean(input.channelSecret),
      accessToken: Boolean(input.accessToken),
    });
    return detail(tx, actor, true, saved);
  });
}

async function audit(
  tx: Tx,
  actor: Actor,
  saved: LineChannelRow,
  before: LineChannelView | null,
  action: 'CREATED' | 'UPDATED',
  correlationId: string,
  changedSecrets: { channelSecret: boolean; accessToken: boolean; icon?: boolean },
) {
  const after = view(actor.tenantId, saved);
  const baseline: Record<string, unknown> = { ...(before ?? LINE_CHANNEL_DEFAULTS) };
  if (!before) baseline.hasIcon = false;
  const changedKeys = [
    ...[...Object.keys(LINE_CHANNEL_DEFAULTS), 'hasIcon']
      .filter(
        (key) =>
          JSON.stringify(baseline[key]) !==
          JSON.stringify((after as unknown as Record<string, unknown>)[key]),
      )
      .map((key) => (key === 'hasIcon' ? 'icon' : key)),
    // a new secret or token is a change even when it ends like the old one
    ...(changedSecrets.channelSecret ? ['channelSecret'] : []),
    ...(changedSecrets.accessToken ? ['accessToken'] : []),
    // replacing an icon keeps hasIcon true, so the change is named directly
    ...(changedSecrets.icon ? ['icon'] : []),
  ];
  const unique = [...new Set(changedKeys)].sort();
  await tx.lineChannelAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      channelId: saved.id,
      actorUserId: actor.userId,
      action,
      changedKeys: unique,
      ...(before ? { before: auditView(before) as unknown as Prisma.InputJsonObject } : {}),
      after: auditView(after) as unknown as Prisma.InputJsonObject,
      correlationId,
    },
  });
}

/** #1095 adds an Official Account to the tenant. */
export const createLineChannel = (
  database: PrismaClient,
  dependencies: LineChannelDependencies,
  actor: Actor,
  body: unknown,
  correlationId: string,
  onReplay?: () => void,
) => saveChannel(database, dependencies, actor, 'new', body, correlationId, onReplay);

/** #1095 saves the Official Account with this id. */
export const updateLineChannel = (
  database: PrismaClient,
  dependencies: LineChannelDependencies,
  actor: Actor,
  id: string,
  body: unknown,
  correlationId: string,
) => saveChannel(database, dependencies, actor, { id }, body, correlationId);

/** The singular save of the Console that has not moved to the list: the oldest channel, created when none. */
export const saveLineChannel = (
  database: PrismaClient,
  dependencies: LineChannelDependencies,
  actor: Actor,
  body: unknown,
  correlationId: string,
) => saveChannel(database, dependencies, actor, 'oldest', body, correlationId);

/** #1095 sets or replaces the icon of a channel; the bytes are checked here, never trusted from the client. */
export async function setLineChannelIcon(
  database: PrismaClient,
  actor: Actor,
  id: string,
  upload: { bytes: Uint8Array; declaredType?: string | null },
  correlationId: string,
) {
  const icon = validateChannelIcon(upload.bytes, upload.declaredType);
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if ((await chatRoleOf(tx, actor)) !== 'ADMIN') throw new WebchatError('FORBIDDEN');
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    const current = await byId(tx, actor.tenantId, id);
    const saved = await tx.lineChannel.update({
      where: { tenantId_id: { tenantId: actor.tenantId, id: current.id } },
      // the icon is not a setting the form compares by revision, so it does not make a form open elsewhere stale
      data: {
        icon: icon.bytes,
        iconMime: icon.mime,
        iconUpdatedAt: new Date(),
        updatedByUserId: actor.userId,
        updatedAt: new Date(),
      },
      select: CHANNEL_SELECT,
    });
    await audit(tx, actor, saved, view(actor.tenantId, current), 'UPDATED', correlationId, {
      channelSecret: false,
      accessToken: false,
      icon: true,
    });
    return detail(tx, actor, true, saved);
  });
}

export async function clearLineChannelIcon(
  database: PrismaClient,
  actor: Actor,
  id: string,
  correlationId: string,
) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if ((await chatRoleOf(tx, actor)) !== 'ADMIN') throw new WebchatError('FORBIDDEN');
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    const current = await byId(tx, actor.tenantId, id);
    if (current.iconMime === null) return detail(tx, actor, true, current);
    const saved = await tx.lineChannel.update({
      where: { tenantId_id: { tenantId: actor.tenantId, id: current.id } },
      data: {
        icon: null,
        iconMime: null,
        iconUpdatedAt: null,
        updatedByUserId: actor.userId,
        updatedAt: new Date(),
      },
      select: CHANNEL_SELECT,
    });
    await audit(tx, actor, saved, view(actor.tenantId, current), 'UPDATED', correlationId, {
      channelSecret: false,
      accessToken: false,
    });
    return detail(tx, actor, true, saved);
  });
}

/** The icon bytes of a channel, or null when it has none. `role` is who may ask: Console staff or an Agent. */
export async function readLineChannelIcon(
  database: PrismaClient,
  actor: Actor,
  id: string,
  role: 'STAFF' | 'AGENT',
) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if (role === 'STAFF') await chatRoleOf(tx, actor);
    else {
      const user = await tx.user.findFirst({
        where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
        select: { id: true },
      });
      if (!user) throw new WebchatError('FORBIDDEN');
    }
    const row = await tx.lineChannel.findFirst({
      where: { tenantId: actor.tenantId, id: webchatUuid(id) },
      select: { icon: true, iconMime: true, iconUpdatedAt: true },
    });
    if (!row?.icon || !row.iconMime || !row.iconUpdatedAt) return null;
    return { bytes: row.icon, mime: row.iconMime, updatedAt: row.iconUpdatedAt };
  });
}
