import { withTenantDatabaseTransaction, type Prisma, type PrismaClient } from '@d-contact/db';
import { describeBackgroundError, startBackgroundLoop } from './background-loop.js';
import { recordChatEvent } from './internal-chat-events.js';
import { chatObjectKey } from './internal-chat-files.js';
import { digestChatFile, type InternalChatMedia } from './internal-chat-media.js';

async function maintenance<T>(
  database: PrismaClient,
  tenantId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return withTenantDatabaseTransaction(
    database,
    tenantId,
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.chat_maintenance', 'on', true)`;
      return work(tx);
    },
    { timeout: 35_000 },
  );
}

export function eraseExpiredChatMessages(database: PrismaClient, tenantId: string) {
  return maintenance(database, tenantId, async (tx) => {
    await tx.$executeRaw`
      WITH direct AS (
        DELETE FROM ic_direct_messages WHERE tenant_id = ${tenantId}::uuid
          AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'
        RETURNING sender_id, client_message_id
      ), team AS (
        DELETE FROM ic_team_messages WHERE tenant_id = ${tenantId}::uuid
          AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'
        RETURNING sender_id, client_message_id
      ), expired AS (
        SELECT false AS team_message, sender_id, client_message_id FROM direct
        UNION ALL SELECT true AS team_message, sender_id, client_message_id FROM team
      )
      DELETE FROM ic_message_reads r USING expired x
      WHERE r.tenant_id = ${tenantId}::uuid AND r.team_message = x.team_message
        AND r.sender_id = x.sender_id AND r.client_message_id = x.client_message_id`;
    await tx.$executeRaw`
      DELETE FROM ic_attachment_audit WHERE tenant_id = ${tenantId}::uuid
        AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'`;
  });
}

/** Backoff between scans of a file the scanner could not answer for: 5 s doubling up to 5 minutes */
export function chatScanRetryDelay(attempts: number) {
  return Math.min(2 ** Math.min(attempts, 16) * 5_000, 300_000);
}

export function maintainChatFiles(
  database: PrismaClient,
  media: InternalChatMedia,
  tenantId: string,
) {
  return maintenance(database, tenantId, async (tx) => {
    const [claim] = await tx.$queryRaw<{ claimed: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext('internal_chat_maintenance'), hashtext(${tenantId})) AS claimed`;
    if (!claim?.claimed) return;
    const file = await tx.internalChatAttachment.findFirst({
      where: { tenantId, expiresAt: { lte: new Date() } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    });
    const pending = await tx.internalChatAttachment.findFirst({
      where: {
        tenantId,
        state: 'PENDING_SCAN',
        scanAfter: { lte: new Date() },
        expiresAt: { gt: new Date() },
      },
      orderBy: [{ scanAfter: 'asc' }, { id: 'asc' }],
    });
    if (file) {
      try {
        await media.remove(chatObjectKey(tenantId, file.id));
        await tx.internalChatAttachment.delete({
          where: { tenantId_id: { tenantId, id: file.id } },
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'internal_chat.file_delete_failed',
            ...describeBackgroundError(error),
          }),
        );
      }
    }
    if (!pending) return;
    let state: 'READY' | 'REJECTED' | 'PENDING_SCAN';
    try {
      const bytes = await media.get(chatObjectKey(tenantId, pending.id));
      state = digestChatFile(bytes) === pending.sha256 ? await media.scan(bytes) : 'REJECTED';
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'internal_chat.file_scan_failed',
          ...describeBackgroundError(error),
        }),
      );
      // An unreachable scanner or store is not a verdict: the file stays closed and is tried again
      state = 'PENDING_SCAN';
    }
    // Linking a staged file does not change its bytes or state. Read it again after updating
    // so a message sent while scanning still gets an invalidation.
    const updated = await tx.internalChatAttachment.update({
      where: { tenantId_id: { tenantId, id: pending.id } },
      data: {
        state,
        scanAttempts: { increment: 1 },
        scanAfter: new Date(Date.now() + chatScanRetryDelay(pending.scanAttempts)),
      },
      select: { messageId: true },
    });
    if (state === 'PENDING_SCAN' || !updated.messageId) return;
    if (pending.teamMessage) {
      await recordChatEvent(tx, tenantId, 'message.sent', {
        audience: 'team',
        audienceId: pending.scopeId,
      });
    } else {
      for (const audienceId of [pending.uploaderId, pending.scopeId]) {
        await recordChatEvent(tx, tenantId, 'message.sent', { audience: 'user', audienceId });
      }
    }
  });
}

export function startInternalChatRetention(database: PrismaClient, media?: InternalChatMedia) {
  const tenants = () => database.tenant.findMany({ select: { id: true } });
  startBackgroundLoop({
    name: 'internal_chat.retention',
    intervalMs: 60_000,
    work: async () => {
      for (const { id } of await tenants()) await eraseExpiredChatMessages(database, id);
    },
  });
  if (!media) return;
  startBackgroundLoop({
    name: 'internal_chat.files',
    intervalMs: 2_000,
    work: async () => {
      for (const { id } of await tenants()) await maintainChatFiles(database, media, id);
    },
  });
}
