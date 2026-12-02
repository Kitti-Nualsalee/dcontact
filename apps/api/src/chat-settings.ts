import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { chatLastSaved, chatRoleOf, type ChatActor } from './chat-channel-common.js';
import { WebchatError } from './webchat-errors.js';

/**
 * #1095: the chat settings every chat channel of a tenant shares (Console; the Supervisor reads, the Admin
 * saves). The number of chats one Agent may hold at once belongs to the Agent, not to a widget or an
 * Official Account, so it is kept here. Until the first save the tenant has the default and `revision: 0`.
 */

type Tx = Prisma.TransactionClient;

export const CHAT_DEFAULT_MAX_PER_AGENT = 3;

export interface ChatSettings {
  maxChatsPerAgent: number;
}

const DEFAULTS: ChatSettings = Object.freeze({ maxChatsPerAgent: CHAT_DEFAULT_MAX_PER_AGENT });

const invalid = (field: string) => new WebchatError('VALIDATION_FAILED', { field });

export function parseChatSettingsInput(body: unknown): {
  expectedRevision: number;
  settings: ChatSettings;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new WebchatError('VALIDATION_FAILED');
  const input = body as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(
    (key) => key !== 'expectedRevision' && key !== 'maxChatsPerAgent',
  );
  if (unknownKey) throw invalid(unknownKey);
  const whole = (value: unknown, field: string, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      throw invalid(field);
    return value;
  };
  return {
    expectedRevision: whole(input.expectedRevision, 'expectedRevision', 0, 2_147_483_647),
    settings: { maxChatsPerAgent: whole(input.maxChatsPerAgent, 'maxChatsPerAgent', 1, 10) },
  };
}

/** The limit the Router and the Agent's chat list use; the default until the Admin sets one. */
export async function readTenantMaxChatsPerAgent(tx: Tx, tenantId: string): Promise<number> {
  const row = await tx.tenantChatSettings.findUnique({
    where: { tenantId },
    select: { maxChatsPerAgent: true },
  });
  return row?.maxChatsPerAgent ?? CHAT_DEFAULT_MAX_PER_AGENT;
}

function view(row: { maxChatsPerAgent: number; revision: number } | null) {
  return {
    revision: row?.revision ?? 0,
    maxChatsPerAgent: row?.maxChatsPerAgent ?? DEFAULTS.maxChatsPerAgent,
  };
}

export async function readChatSettings(database: PrismaClient, actor: ChatActor) {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    const role = await chatRoleOf(tx, actor);
    const row = await tx.tenantChatSettings.findUnique({ where: { tenantId: actor.tenantId } });
    return {
      tenantId: actor.tenantId,
      canEdit: role === 'ADMIN',
      settings: view(row),
      lastSaved: await chatLastSaved(tx, actor.tenantId, row),
    };
  });
}

/**
 * Saves the shared settings inside a transaction the caller already holds; the caller has checked the role,
 * taken the lock and compared the revision. Returns the row and whether anything changed.
 */
export async function writeChatSettings(
  tx: Tx,
  actor: ChatActor,
  settings: ChatSettings,
  correlationId: string,
) {
  const current = await tx.tenantChatSettings.findUnique({ where: { tenantId: actor.tenantId } });
  if (current && current.maxChatsPerAgent === settings.maxChatsPerAgent) return current;
  const before = current ? view(current) : null;
  const saved = current
    ? await tx.tenantChatSettings.update({
        where: { tenantId: actor.tenantId },
        data: {
          ...settings,
          revision: current.revision + 1,
          updatedByUserId: actor.userId,
          updatedAt: new Date(),
        },
      })
    : await tx.tenantChatSettings.create({
        data: { tenantId: actor.tenantId, ...settings, updatedByUserId: actor.userId },
      });
  await tx.tenantChatSettingsAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: current ? 'UPDATED' : 'CREATED',
      changedKeys: ['maxChatsPerAgent'],
      ...(before ? { before: before as unknown as Prisma.InputJsonObject } : {}),
      after: view(saved) as unknown as Prisma.InputJsonObject,
      correlationId,
    },
  });
  return saved;
}

export const chatSettingsLockKey = (tenantId: string) => `dc:v1:chat-settings:${tenantId}`;

export async function saveChatSettings(
  database: PrismaClient,
  actor: ChatActor,
  body: unknown,
  correlationId: string,
) {
  const { expectedRevision, settings } = parseChatSettingsInput(body);
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    if ((await chatRoleOf(tx, actor)) !== 'ADMIN') throw new WebchatError('FORBIDDEN');
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${chatSettingsLockKey(actor.tenantId)}, 0))`,
    );
    const current = await tx.tenantChatSettings.findUnique({ where: { tenantId: actor.tenantId } });
    if ((current?.revision ?? 0) !== expectedRevision) throw new WebchatError('REVISION_CONFLICT');
    const saved = await writeChatSettings(tx, actor, settings, correlationId);
    return {
      tenantId: actor.tenantId,
      canEdit: true,
      settings: view(saved),
      lastSaved: await chatLastSaved(tx, actor.tenantId, saved),
    };
  });
}
