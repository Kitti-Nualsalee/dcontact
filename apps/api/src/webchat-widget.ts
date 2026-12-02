import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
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
import {
  chatSettingsLockKey,
  readTenantMaxChatsPerAgent,
  writeChatSettings,
} from './chat-settings.js';
import { WebchatError, webchatUuid } from './webchat-errors.js';

/**
 * #1044: the web chat widget settings of a tenant (Console, Admin only).
 *
 * - #1095: a tenant has any number of widgets (one per site), each with a name and an optional icon. The
 *   chat limit per Agent is no longer here: it is a tenant setting shared with LINE (chat-settings.ts).
 * - The singular `widget` calls stay for the Console that has not moved to the list yet: they work on the
 *   oldest widget, and the first save creates it.
 * - A widget can be enabled only with a queue and at least one allowed origin; the database checks the
 *   same rule, so an enabled widget is never left unable to take work.
 * - Every save is compared with `expectedRevision` and recorded in the audit with the changed keys.
 */

type Tx = Prisma.TransactionClient;
type Actor = ChatActor;

export const WEBCHAT_MAX_ORIGINS = 10;
export const WEBCHAT_MAX_GREETING = 500;

export interface WebchatWidgetSettings {
  displayName: string;
  enabled: boolean;
  queueId: string | null;
  allowedOrigins: string[];
  greetingTh: string;
  greetingEn: string;
  idleTimeoutSec: number;
}

export interface WebchatWidgetView extends WebchatWidgetSettings, ChannelIconView {
  /** null until the first save (singular call only) */
  id: string | null;
  revision: number;
  /** null until the first save */
  updatedAt: string | null;
  /** only in a list: the name of the queue, null when it is gone */
  queueName?: string | null;
}

export const WEBCHAT_WIDGET_DEFAULTS: WebchatWidgetSettings = Object.freeze({
  displayName: 'Web Chat',
  enabled: false,
  queueId: null,
  allowedOrigins: [] as string[],
  greetingTh: '',
  greetingEn: '',
  idleTimeoutSec: 600,
});

const invalid = (field: string) => new WebchatError('VALIDATION_FAILED', { field });

/**
 * An origin exactly as a browser sends it: scheme, host and a non-default port. https only, except
 * http for a loopback host so a developer can try the widget on their own machine.
 */
export function normalizeWebchatOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 255) throw invalid('allowedOrigins');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('allowedOrigins');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // The origin goes into `Content-Security-Policy: frame-ancestors`, so it must be one exact host:
  // no wildcard and nothing a CSP parser would read as another source or directive.
  if (
    !loopback &&
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(url.hostname)
  )
    throw invalid('allowedOrigins');
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash ||
    !url.hostname
  )
    throw invalid('allowedOrigins');
  return url.origin;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalid(field);
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  // eslint-disable-next-line no-control-regex
  if (
    [...normalized].length > WEBCHAT_MAX_GREETING ||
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
  'allowedOrigins',
  'greetingTh',
  'greetingEn',
  'idleTimeoutSec',
];

/**
 * create: a new widget (no revision yet); update: a widget by id; legacy: the singular call, where the name
 * may be left out (the existing one is kept) and the chat limit still travels with the widget.
 */
export type WebchatWidgetInputMode = 'create' | 'update' | 'legacy';

export function parseWebchatWidgetInput(body: unknown, mode: WebchatWidgetInputMode = 'update') {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new WebchatError('VALIDATION_FAILED');
  const input = body as Record<string, unknown>;
  const allowed = [
    ...KEYS,
    ...(mode === 'create' ? ['id'] : ['expectedRevision']),
    ...(mode === 'legacy' ? ['maxChatsPerAgent'] : []),
  ];
  const unknownKey = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknownKey) throw invalid(unknownKey);
  if (typeof input.enabled !== 'boolean') throw invalid('enabled');
  if (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.length > WEBCHAT_MAX_ORIGINS)
    throw invalid('allowedOrigins');
  const allowedOrigins = [...new Set(input.allowedOrigins.map(normalizeWebchatOrigin))];
  const queueId = input.queueId === null ? null : webchatUuid(input.queueId, 'VALIDATION_FAILED');
  const idleTimeoutSec = integer(input.idleTimeoutSec, 'idleTimeoutSec', 60, 3600);
  if (idleTimeoutSec % 60 !== 0) throw invalid('idleTimeoutSec');
  const settings = {
    displayName:
      mode === 'legacy' && input.displayName === undefined
        ? undefined
        : parseChannelName(input.displayName),
    enabled: input.enabled,
    queueId,
    allowedOrigins,
    greetingTh: text(input.greetingTh, 'greetingTh'),
    greetingEn: text(input.greetingEn, 'greetingEn'),
    idleTimeoutSec,
  };
  if (settings.enabled && !settings.queueId) throw invalid('queueId');
  if (settings.enabled && settings.allowedOrigins.length === 0) throw invalid('allowedOrigins');
  return {
    // a client-generated id lets a create that was retried after its answer was lost find the first one
    clientId:
      mode === 'create' && input.id !== undefined
        ? webchatUuid(input.id, 'VALIDATION_FAILED')
        : undefined,
    expectedRevision:
      mode === 'create' ? 0 : integer(input.expectedRevision, 'expectedRevision', 0, 2_147_483_647),
    settings,
    maxChatsPerAgent:
      mode === 'legacy' ? integer(input.maxChatsPerAgent, 'maxChatsPerAgent', 1, 10) : undefined,
  };
}

async function requireAdmin(tx: Tx, actor: Actor) {
  if ((await chatRoleOf(tx, actor)) !== 'ADMIN') throw new WebchatError('FORBIDDEN');
}

/** every column but the icon bytes, which a list or a save never needs */
const WIDGET_SELECT = {
  tenantId: true,
  id: true,
  displayName: true,
  iconMime: true,
  iconUpdatedAt: true,
  enabled: true,
  queueId: true,
  allowedOrigins: true,
  greetingTh: true,
  greetingEn: true,
  idleTimeoutSec: true,
  revision: true,
  updatedByUserId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.WebchatWidgetSelect;
type WidgetRow = Prisma.WebchatWidgetGetPayload<{ select: typeof WIDGET_SELECT }>;

const lockKey = (tenantId: string) => `dc:v1:webchat-widget:${tenantId}`;

function view(row: WidgetRow | null): WebchatWidgetView {
  if (!row)
    return {
      id: null,
      revision: 0,
      ...WEBCHAT_WIDGET_DEFAULTS,
      allowedOrigins: [],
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
    allowedOrigins: [...row.allowedOrigins],
    greetingTh: row.greetingTh,
    greetingEn: row.greetingEn,
    idleTimeoutSec: row.idleTimeoutSec,
    ...iconView(row),
  };
}

async function detail(tx: Tx, actor: Actor, canEdit: boolean, row: WidgetRow | null) {
  return {
    tenantId: actor.tenantId,
    canEdit,
    widget: view(row),
    lastSaved: await chatLastSaved(tx, actor.tenantId, row),
    queues: await chatQueueOptions(tx, actor.tenantId),
  };
}

async function oldest(tx: Tx, tenantId: string) {
  return tx.webchatWidget.findFirst({
    where: { tenantId },
    select: WIDGET_SELECT,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

async function byId(tx: Tx, tenantId: string, idValue: string) {
  const row = await tx.webchatWidget.findFirst({
    where: { tenantId, id: webchatUuid(idValue) },
    select: WIDGET_SELECT,
  });
  if (!row) throw new WebchatError('NOT_FOUND');
  return row;
}

/** every widget of the tenant, oldest first */
export async function listWebchatWidgets(database: PrismaClient, actor: Actor) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const role = await chatRoleOf(tx, actor);
    const rows = await tx.webchatWidget.findMany({
      where: { tenantId: actor.tenantId },
      select: WIDGET_SELECT,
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
      widgets: rows.map((row) => ({ ...view(row), queueName: queueName(row.queueId) })),
      queues: await chatQueueOptions(tx, actor.tenantId),
    };
  });
}

export async function readWebchatWidgetById(database: PrismaClient, actor: Actor, id: string) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const role = await chatRoleOf(tx, actor);
    return detail(tx, actor, role === 'ADMIN', await byId(tx, actor.tenantId, id));
  });
}

/** The oldest widget of the tenant, for the Console that still shows one; the defaults when there is none. */
export async function readWebchatWidget(database: PrismaClient, actor: Actor) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    // the Supervisor reads the settings; only the Admin saves them
    const role = await chatRoleOf(tx, actor);
    const result = await detail(tx, actor, role === 'ADMIN', await oldest(tx, actor.tenantId));
    return {
      ...result,
      widget: {
        ...result.widget,
        maxChatsPerAgent: await readTenantMaxChatsPerAgent(tx, actor.tenantId),
      },
    };
  });
}

async function checkQueue(tx: Tx, tenantId: string, queueId: string | null) {
  if (!queueId) return;
  const queue = await tx.queue.findFirst({
    where: { tenantId, id: queueId, isActive: true },
    select: { id: true },
  });
  if (!queue) throw invalid('queueId');
}

/** Writes one widget and its audit event; the caller has checked the role, the lock and the revision. */
async function persist(
  tx: Tx,
  actor: Actor,
  current: WidgetRow | null,
  settings: Omit<WebchatWidgetSettings, 'displayName'> & { displayName?: string | undefined },
  correlationId: string,
  newId?: string,
) {
  await checkQueue(tx, actor.tenantId, settings.queueId);
  const before = current ? view(current) : null;
  const data = {
    ...settings,
    displayName:
      settings.displayName ?? current?.displayName ?? WEBCHAT_WIDGET_DEFAULTS.displayName,
  };
  const saved = current
    ? await tx.webchatWidget.update({
        where: { tenantId_id: { tenantId: actor.tenantId, id: current.id } },
        data: {
          ...data,
          revision: current.revision + 1,
          updatedByUserId: actor.userId,
          updatedAt: new Date(),
        },
        select: WIDGET_SELECT,
      })
    : await tx.webchatWidget.create({
        data: {
          tenantId: actor.tenantId,
          ...(newId ? { id: newId } : {}),
          ...data,
          updatedByUserId: actor.userId,
        },
        select: WIDGET_SELECT,
      });
  await audit(tx, actor, saved, before, current ? 'UPDATED' : 'CREATED', correlationId);
  return saved;
}

/** what the audit keeps of a widget: the settings, not when they were saved */
function auditView(value: WebchatWidgetView) {
  const { updatedAt: _at, queueName: _queue, ...rest } = value;
  return rest as unknown as Prisma.InputJsonObject;
}

async function audit(
  tx: Tx,
  actor: Actor,
  saved: WidgetRow,
  before: WebchatWidgetView | null,
  action: 'CREATED' | 'UPDATED',
  correlationId: string,
  iconChanged = false,
) {
  const after = view(saved);
  const baseline: Record<string, unknown> = {
    ...(before ?? WEBCHAT_WIDGET_DEFAULTS),
    hasIcon: before?.hasIcon ?? false,
  };
  const changedKeys = [
    ...(Object.keys(WEBCHAT_WIDGET_DEFAULTS) as (keyof WebchatWidgetSettings)[]),
    'hasIcon',
  ]
    // a new widget is compared with the defaults, so the audit names what the Admin actually set
    .filter(
      (key) =>
        JSON.stringify(baseline[key]) !==
        JSON.stringify((after as unknown as Record<string, unknown>)[key]),
    )
    .map((key) => (key === 'hasIcon' ? 'icon' : key));
  // replacing an icon keeps hasIcon true, so the change is named directly
  if (iconChanged && !changedKeys.includes('icon')) changedKeys.push('icon');
  changedKeys.sort();
  await tx.webchatWidgetAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      widgetId: saved.id,
      actorUserId: actor.userId,
      action,
      changedKeys,
      ...(before ? { before: auditView(before) } : {}),
      after: auditView(after),
      correlationId,
    },
  });
}

/**
 * #1095 adds a widget to the tenant. With a client-generated `id`, a widget of this tenant that already has
 * it is returned as it is (`onReplay` is called) and nothing is created, so a create retried after its
 * answer was lost does not make a second widget. The key is (tenant, id): the same id in another tenant is
 * another row that this tenant never sees, so the id cannot reach across tenants.
 */
export async function createWebchatWidget(
  database: PrismaClient,
  actor: Actor,
  body: unknown,
  correlationId: string,
  onReplay?: () => void,
) {
  const { settings, clientId } = parseWebchatWidgetInput(body, 'create');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    if (clientId) {
      const existing = await tx.webchatWidget.findFirst({
        where: { tenantId: actor.tenantId, id: clientId },
        select: WIDGET_SELECT,
      });
      if (existing) {
        onReplay?.();
        return detail(tx, actor, true, existing);
      }
    }
    checkChannelLimit(await tx.webchatWidget.count({ where: { tenantId: actor.tenantId } }));
    const saved = await persist(tx, actor, null, settings, correlationId, clientId);
    return detail(tx, actor, true, saved);
  });
}

/** #1095 saves the widget with this id. */
export async function updateWebchatWidget(
  database: PrismaClient,
  actor: Actor,
  id: string,
  body: unknown,
  correlationId: string,
) {
  const { expectedRevision, settings } = parseWebchatWidgetInput(body, 'update');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    // One writer per tenant at a time, so two Admins saving together cannot both pass the revision check.
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    const current = await byId(tx, actor.tenantId, id);
    if (current.revision !== expectedRevision) throw new WebchatError('REVISION_CONFLICT');
    return detail(tx, actor, true, await persist(tx, actor, current, settings, correlationId));
  });
}

/**
 * The singular save of the Console that has not moved to the list: the oldest widget, created when there is
 * none. The chat limit it still carries is stored as the tenant setting.
 */
export async function saveWebchatWidget(
  database: PrismaClient,
  actor: Actor,
  body: unknown,
  correlationId: string,
) {
  const { expectedRevision, settings, maxChatsPerAgent } = parseWebchatWidgetInput(body, 'legacy');
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    const current = await oldest(tx, actor.tenantId);
    if ((current?.revision ?? 0) !== expectedRevision) throw new WebchatError('REVISION_CONFLICT');
    if (!current)
      checkChannelLimit(await tx.webchatWidget.count({ where: { tenantId: actor.tenantId } }));
    const saved = await persist(tx, actor, current, settings, correlationId);
    let limit = await readTenantMaxChatsPerAgent(tx, actor.tenantId);
    if (maxChatsPerAgent !== undefined && maxChatsPerAgent !== limit) {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${chatSettingsLockKey(actor.tenantId)}, 0))`,
      );
      limit = (await writeChatSettings(tx, actor, { maxChatsPerAgent }, correlationId))
        .maxChatsPerAgent;
    }
    const result = await detail(tx, actor, true, saved);
    return { ...result, widget: { ...result.widget, maxChatsPerAgent: limit } };
  });
}

/** #1095 sets or replaces the icon of a widget; the bytes are checked here, never trusted from the client. */
export async function setWebchatWidgetIcon(
  database: PrismaClient,
  actor: Actor,
  id: string,
  upload: { bytes: Uint8Array; declaredType?: string | null },
  correlationId: string,
) {
  const icon = validateChannelIcon(upload.bytes, upload.declaredType);
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    const current = await byId(tx, actor.tenantId, id);
    const saved = await tx.webchatWidget.update({
      where: { tenantId_id: { tenantId: actor.tenantId, id: current.id } },
      // the icon is not a setting the form compares by revision, so it does not make a form open elsewhere stale
      data: {
        icon: icon.bytes,
        iconMime: icon.mime,
        iconUpdatedAt: new Date(),
        updatedByUserId: actor.userId,
        updatedAt: new Date(),
      },
      select: WIDGET_SELECT,
    });
    await audit(tx, actor, saved, view(current), 'UPDATED', correlationId, true);
    return detail(tx, actor, true, saved);
  });
}

export async function clearWebchatWidgetIcon(
  database: PrismaClient,
  actor: Actor,
  id: string,
  correlationId: string,
) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(actor.tenantId)}, 0))`,
    );
    const current = await byId(tx, actor.tenantId, id);
    if (current.iconMime === null) return detail(tx, actor, true, current);
    const saved = await tx.webchatWidget.update({
      where: { tenantId_id: { tenantId: actor.tenantId, id: current.id } },
      data: {
        icon: null,
        iconMime: null,
        iconUpdatedAt: null,
        updatedByUserId: actor.userId,
        updatedAt: new Date(),
      },
      select: WIDGET_SELECT,
    });
    await audit(tx, actor, saved, view(current), 'UPDATED', correlationId);
    return detail(tx, actor, true, saved);
  });
}

/** The icon bytes of a widget, or null when it has none. `role` is who may ask: Console staff or an Agent. */
export async function readWebchatWidgetIcon(
  database: PrismaClient,
  actor: Actor,
  id: string,
  role: 'STAFF' | 'AGENT',
) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if (role === 'STAFF') await chatRoleOf(tx, actor);
    else await requireActiveUser(tx, actor);
    const row = await tx.webchatWidget.findFirst({
      where: { tenantId: actor.tenantId, id: webchatUuid(id) },
      select: { icon: true, iconMime: true, iconUpdatedAt: true },
    });
    if (!row?.icon || !row.iconMime || !row.iconUpdatedAt) return null;
    return { bytes: row.icon, mime: row.iconMime, updatedAt: row.iconUpdatedAt };
  });
}

async function requireActiveUser(tx: Tx, actor: Actor) {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { id: true },
  });
  if (!user) throw new WebchatError('FORBIDDEN');
}
