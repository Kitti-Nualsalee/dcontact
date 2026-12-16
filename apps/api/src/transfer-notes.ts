import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { startBackgroundLoop } from './background-loop.js';

/** As long as the messages of the internal chat and the history of Phone calls */
export const TRANSFER_NOTE_DAYS = 180;

/**
 * T7 (#1267, ADR-043 item 6): a note to the next Agent is personal data. Nobody can read it once that Agent's work is
 * finished, so it is erased; the transfer itself stays, because the history and the reports need it.
 */
export function eraseExpiredTransferNotes(database: PrismaClient, tenantId: string) {
  return withTenantDatabaseTransaction(
    database,
    tenantId,
    (transaction) => transaction.$executeRaw`
      UPDATE voice_transfers SET note = NULL
      WHERE tenant_id = ${tenantId}::uuid AND note IS NOT NULL
        AND ended_at < clock_timestamp() - ${`${TRANSFER_NOTE_DAYS} days`}::interval`,
  );
}

/** Runs with transfer switched off too: what was written before still expires. */
export function startTransferNoteRetention(database: PrismaClient) {
  return startBackgroundLoop({
    name: 'voice_transfer.note_retention',
    intervalMs: 60 * 60_000,
    work: async () => {
      for (const { id } of await database.tenant.findMany({ select: { id: true } }))
        await eraseExpiredTransferNotes(database, id);
    },
  });
}
