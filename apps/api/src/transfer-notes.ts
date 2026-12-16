import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { startBackgroundLoop } from './background-loop.js';

/** As long as the messages of the internal chat and the history of Phone calls */
export const TRANSFER_NOTE_DAYS = 180;

/**
 * T7 (#1267, ADR-043 item 6): a note to the next Agent is personal data. Nobody can read it once that Agent's work is
 * finished, so it is erased; the transfer itself stays, because the history and the reports need it.
 */
export async function eraseExpiredTransferNotes(
  database: PrismaClient,
  tenantId: string,
  batch = 1_000,
) {
  let erased = 0;
  // in parts, so that a long backlog never runs out of the time of one transaction
  for (;;) {
    const count = await withTenantDatabaseTransaction(
      database,
      tenantId,
      (transaction) => transaction.$executeRaw`
        UPDATE voice_transfers SET note = NULL
        WHERE tenant_id = ${tenantId}::uuid AND id IN (
          SELECT id FROM voice_transfers
          WHERE tenant_id = ${tenantId}::uuid AND note IS NOT NULL
            AND ended_at < clock_timestamp() - ${`${TRANSFER_NOTE_DAYS} days`}::interval
          ORDER BY ended_at LIMIT ${batch})`,
    );
    erased += count;
    if (count < batch) return erased;
  }
}

/** Runs with transfer switched off too: what was written before still expires. */
export function startTransferNoteRetention(database: PrismaClient) {
  const loop = startBackgroundLoop({
    name: 'voice_transfer.note_retention',
    intervalMs: 60 * 60_000,
    work: async () => {
      let failure: unknown;
      for (const { id } of await database.tenant.findMany({ select: { id: true } }))
        // one tenant that fails must not keep the notes of the others
        await eraseExpiredTransferNotes(database, id).catch((error: unknown) => {
          failure ??= error;
        });
      if (failure) throw failure;
    },
  });
  // now too: a server that is restarted often would never get to the end of the first hour
  void loop.runOnce();
  return loop;
}
