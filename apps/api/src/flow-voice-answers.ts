/**
 * #1365 the answer of a voice bot reaches a voice flow through the database. The voice flow host runs in the
 * telephony node, so the API (the outbound worker and the signed callback) only keeps the answer on the bot's
 * session and wakes the run; the host gives it to the flow on its next tick and hangs up the bot's leg.
 */
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import type { FlowRunState } from '@d-contact/flow-engine';
import type { DeliverFlowAnswer, FlowAnswer } from './flow-outbound-worker.js';

type Tx = Prisma.TransactionClient;

/**
 * Keeps the answer when the work is in a voice flow; false = not a voice flow, the caller delivers it to chat.
 * A claim that was lost, or an answer for a request the flow no longer waits on, is dropped (and counts as taken).
 */
export async function keepVoiceBotAnswer(
  database: PrismaClient,
  tenantId: string,
  interactionId: string,
  answer: FlowAnswer,
  claim: (tx: Tx) => Promise<boolean>,
): Promise<boolean> {
  return withTenantDatabaseTransaction(database, tenantId, async (tx) => {
    const [run] = await tx.$queryRaw<{ id: string; state: FlowRunState }[]>(Prisma.sql`
      SELECT id, state FROM flow_runs
      WHERE tenant_id = ${tenantId}::uuid AND interaction_id = ${interactionId}::uuid AND ended_at IS NULL
        AND entry_kind = 'VOICE_DESTINATION'
      FOR NO KEY UPDATE`);
    if (!run) return false;
    if (!(await claim(tx))) return true;
    const wait = run.state.wait;
    if (
      answer.type === 'http.result' ||
      wait?.kind !== 'PARTICIPANT' ||
      wait.token !== answer.token
    )
      return true;
    await tx.$executeRaw(Prisma.sql`
      UPDATE automation_sessions SET voice_answer = ${JSON.stringify(answer)}::jsonb
      WHERE tenant_id = ${tenantId}::uuid AND run_id = ${run.id}::uuid
        AND session_key = ${wait.sessionKey} AND status = 'OPEN'`);
    await tx.$executeRaw(Prisma.sql`
      UPDATE flow_runs SET wake_at = clock_timestamp()
      WHERE tenant_id = ${tenantId}::uuid AND id = ${run.id}::uuid`);
    return true;
  });
}

/** Voice flows first, then chat. */
export function deliverFlowAnswerTo(
  database: PrismaClient,
  chat: DeliverFlowAnswer,
): DeliverFlowAnswer {
  return async (tenantId, interactionId, answer, claim) => {
    if (await keepVoiceBotAnswer(database, tenantId, interactionId, answer, claim)) return;
    await chat(tenantId, interactionId, answer, claim);
  };
}
