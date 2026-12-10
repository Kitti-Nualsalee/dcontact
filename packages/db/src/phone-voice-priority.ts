/**
 * #1112 Phone (ADR-040, owner decision 3): customer work has the voice first. Shared by the API (a call the user
 * dials) and Telephony (a call to the user's Phone number), so both decide the same way under the same lock.
 */
import { Prisma } from '@prisma/client';

/** customer-work states in which the user may not start or ring for a Phone call */
export const PHONE_CUSTOMER_WORK_STATES: readonly string[] = [
  'AVAILABLE',
  'RESERVED',
  'BUSY',
  'ACW',
];

export interface PhoneVoiceState {
  /** the latest customer-work state of the user; null for a user who never had one (not an Agent) */
  agentState: string | null;
  /** an interaction offered to, on or in wrap-up with the user */
  customerWork: boolean;
  /** a Phone call of the user not yet over */
  phoneCallLive: boolean;
}

/** whether the voice is taken: by customer work, or by another Phone call */
export function phoneVoiceBusy(state: PhoneVoiceState): boolean {
  return (
    state.phoneCallLive ||
    state.customerWork ||
    (state.agentState !== null && PHONE_CUSTOMER_WORK_STATES.includes(state.agentState))
  );
}

/**
 * Takes the user's Phone lock for the rest of the transaction, then reads what holds the user's voice. Two calls
 * (dialled or incoming) therefore cannot both find the user free
 */
export async function lockPhoneVoiceState(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
): Promise<PhoneVoiceState> {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`phone:${tenantId}:${userId}`}, 0))`;
  const [state] = await transaction.$queryRaw<PhoneVoiceState[]>`
    SELECT
      (SELECT s.state::text FROM agent_state_logs s
       WHERE s.tenant_id = ${tenantId}::uuid AND s.user_id = ${userId}::uuid
       ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS "agentState",
      EXISTS (SELECT 1 FROM interactions i
              WHERE i.tenant_id = ${tenantId}::uuid AND i.agent_id = ${userId}::uuid
                AND i.state IN ('ASSIGNED', 'ACTIVE', 'WRAPUP')) AS "customerWork",
      EXISTS (SELECT 1 FROM phone_calls p
              WHERE p.tenant_id = ${tenantId}::uuid AND p.user_id = ${userId}::uuid
                AND p.status IN ('PENDING', 'DIALING', 'ANSWERED')) AS "phoneCallLive"`;
  return state;
}
