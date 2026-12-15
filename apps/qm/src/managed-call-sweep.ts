import { Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { QmTranscriptionWorkflow } from './qm-transcription-workflow.js';

/** The first pass of a worker looks back this far, for the calls that ended while no worker ran. */
export const MANAGED_SWEEP_FIRST_MS = 24 * 60 * 60 * 1_000;
/** Later passes overlap this much: the recording of a call may be closed a little after the call itself. */
export const MANAGED_SWEEP_OVERLAP_MS = 15 * 60 * 1_000;
const BATCH = 200;

/**
 * AM2.4 (#1259): calls of a managed queue send no `interaction.ended` to Kafka. The managed runtime writes the
 * event to the database in the transaction that ends the call, with `transcription` when the queue wants it,
 * and this sweep makes the jobs. A job per interaction is unique, so a second pass over a call does nothing.
 */
export class ManagedCallSweep {
  /** per tenant, when the last complete pass started */
  private readonly swept = new Map<string, number>();

  constructor(
    private readonly database: PrismaClient,
    private readonly workflow: Pick<QmTranscriptionWorkflow, 'ensureAutomaticJob'>,
  ) {}

  async sweep(now = new Date()): Promise<string[]> {
    const tenants = await this.database.tenant.findMany({ select: { id: true } });
    const created: string[] = [];
    for (const { id: tenantId } of tenants) {
      try {
        const last = this.swept.get(tenantId);
        const since = new Date(
          last === undefined
            ? now.getTime() - MANAGED_SWEEP_FIRST_MS
            : last - MANAGED_SWEEP_OVERLAP_MS,
        );
        const calls = await withTenantDatabaseTransaction(this.database, tenantId, (transaction) =>
          transaction.$queryRaw<{ interactionId: string }[]>(Prisma.sql`
            SELECT e.interaction_id AS "interactionId"
            FROM interaction_events e
            JOIN recordings r ON r.tenant_id = e.tenant_id AND r.interaction_id = e.interaction_id
              AND r.ended_at IS NOT NULL AND r.deleted_at IS NULL
            JOIN interactions i ON i.tenant_id = e.tenant_id AND i.id = e.interaction_id
            JOIN queues q ON q.tenant_id = i.tenant_id AND q.id = i.queue_id
              AND q.transcription_mode = 'AUTOMATIC'
            WHERE e.tenant_id = ${tenantId}::uuid AND e.created_at >= ${since}::timestamptz AT TIME ZONE 'UTC'
              AND e.type = 'interaction.ended' AND e.payload->>'transcription' = 'AUTOMATIC'
              AND NOT EXISTS (
                SELECT 1 FROM qm_transcription_jobs j
                WHERE j.tenant_id = e.tenant_id AND j.interaction_id = e.interaction_id
              )
            ORDER BY e.created_at, e.id
            LIMIT ${BATCH}`),
        );
        let complete = calls.length < BATCH;
        for (const { interactionId } of calls) {
          try {
            const job = await this.workflow.ensureAutomaticJob(tenantId, interactionId);
            if (job) created.push(job.jobId);
          } catch (error) {
            complete = false;
            console.error('[qm] managed call could not be queued for transcription', {
              tenantId,
              interactionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        // an incomplete pass leaves the window where it was, so nothing falls out of it
        if (complete) this.swept.set(tenantId, now.getTime());
      } catch (error) {
        console.error('[qm] managed call sweep failed', {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return created;
  }
}
