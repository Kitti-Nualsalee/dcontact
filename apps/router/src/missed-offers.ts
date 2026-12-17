import { Prisma } from '@d-contact/db';

/** `agent_state_logs.reason` of the Not Ready the system sets after the tenant's limit of missed offers (#1325) */
export const MISSED_OFFERS_STATE_REASON = 'missed_offers';

/**
 * #1325 (AM4): whether the Agent has now missed as many offers in a row as the tenant allows. Calls and chats count
 * together. The row starts again when the Agent takes work, and whenever a person sets their state or they sign out;
 * a phone that never rang (`UNREACHED`) and an offer the customer ended neither count nor start it again.
 *
 * The caller holds the Agent's row lock and has just closed the missed offer.
 */
export async function missedOfferLimitReached(
  tx: Prisma.TransactionClient,
  tenantId: string,
  agentId: string,
): Promise<boolean> {
  const policy = await tx.tenantAgentPolicy.findUnique({
    where: { tenantId },
    select: { missedOfferLimit: true },
  });
  if (!policy?.missedOfferLimit) return false;
  // agent_state_logs keeps UTC without a time zone; the offers keep one
  const [row] = await tx.$queryRaw<{ missed: number }[]>(Prisma.sql`
    WITH since AS (
      SELECT GREATEST(
        (SELECT max(s.started_at) AT TIME ZONE 'UTC' FROM agent_state_logs s
          WHERE s.tenant_id = ${tenantId}::uuid AND s.user_id = ${agentId}::uuid
            AND (s.actor_user_id IS NOT NULL OR s.state IN ('OFFLINE', 'BUSY', 'ACW')
              OR s.reason = ${MISSED_OFFERS_STATE_REASON})),
        (SELECT max(o.resolved_at) FROM webchat_offers o
          WHERE o.tenant_id = ${tenantId}::uuid AND o.agent_id = ${agentId}::uuid
            AND o.outcome = 'ACCEPTED'),
        '-infinity'::timestamptz) AS at
    )
    SELECT (
      (SELECT count(*) FROM voice_managed_offers o, since
        WHERE o.tenant_id = ${tenantId}::uuid AND o.agent_id = ${agentId}::uuid
          AND o.outcome = 'TIMED_OUT' AND o.assigned_at > since.at)
      + (SELECT count(*) FROM webchat_offers o, since
        WHERE o.tenant_id = ${tenantId}::uuid AND o.agent_id = ${agentId}::uuid
          AND o.outcome = 'TIMED_OUT' AND o.offered_at > since.at)
    )::int AS missed`);
  return (row?.missed ?? 0) >= policy.missedOfferLimit;
}
