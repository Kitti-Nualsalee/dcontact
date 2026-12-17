import { Prisma } from '@d-contact/db';

/** `agent_state_logs.reason` of the Not Ready the system sets after the tenant's limit of missed offers (#1325) */
export const MISSED_OFFERS_STATE_REASON = 'missed_offers';

/** the shortest time a queue may give an Agent to answer; an offer with less was cut short by the wait of the call */
const SHORTEST_OFFER_SEC = 10;

/**
 * #1325 (AM4): whether the Agent has now missed as many offers in a row as the tenant allows. Calls and chats count
 * together. The row starts again when the Agent takes or finishes work, whenever a person sets their state or they
 * sign out, and when the Admin changes the rule. A phone that never rang (`UNREACHED`), an offer the customer ended
 * and one cut short because the wait of the call ran out neither count nor start it again.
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
    select: { missedOfferLimit: true, updatedAt: true },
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
        ${policy.updatedAt}::timestamptz) AS at
    )
    SELECT (
      (SELECT count(*) FROM voice_managed_offers o, since
        WHERE o.tenant_id = ${tenantId}::uuid AND o.agent_id = ${agentId}::uuid
          AND o.outcome = 'TIMED_OUT' AND o.assigned_at > since.at
          AND o.expires_at >= o.assigned_at + ${SHORTEST_OFFER_SEC} * interval '1 second')
      + (SELECT count(*) FROM webchat_offers o, since
        WHERE o.tenant_id = ${tenantId}::uuid AND o.agent_id = ${agentId}::uuid
          AND o.outcome = 'TIMED_OUT' AND o.offered_at > since.at)
    )::int AS missed`);
  return (row?.missed ?? 0) >= policy.missedOfferLimit;
}
