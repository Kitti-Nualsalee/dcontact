import { Prisma } from '@d-contact/db';

/**
 * T7 (#1267, ADR-043): a transferred call is one piece of work per Agent. The history shows each piece to the team
 * that did it, with where the customer came from and went to.
 */

/**
 * - QUEUE: sent to a queue
 * - CONSULT: to an Agent who was asked first
 * - REQUEUED: the Agent was cut off while the customer was held, who then waited in the same queue again
 */
export type TransferMarkKind = 'QUEUE' | 'CONSULT' | 'REQUEUED';
export interface TransferMark {
  kind: TransferMarkKind;
  /** who sent the customer, or who got them; null for a queue */
  agentName: string | null;
  queueName: string | null;
}
export interface TransferMarks {
  transferredFrom: TransferMark | null;
  transferredTo: TransferMark | null;
}
const NONE: TransferMarks = { transferredFrom: null, transferredTo: null };

export async function readTransferMarks(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  interactionIds: readonly string[],
): Promise<(interactionId: string) => TransferMarks> {
  if (!interactionIds.length) return () => NONE;
  const rows = await transaction.$queryRaw<
    {
      from_id: string;
      to_id: string;
      kind: TransferMarkKind;
      from_agent: string | null;
      from_queue: string | null;
      to_agent: string | null;
      to_queue: string | null;
    }[]
  >(Prisma.sql`
    SELECT t.from_interaction_id AS from_id, t.new_interaction_id AS to_id,
      CASE WHEN t.status = 'COMPLETED' THEN t.kind ELSE 'REQUEUED' END AS kind,
      sender.display_name AS from_agent, source.name AS from_queue,
      CASE WHEN t.status = 'COMPLETED' THEN receiver.display_name END AS to_agent,
      CASE WHEN t.kind = 'QUEUE' THEN target.name ELSE source.name END AS to_queue
    FROM voice_transfers t
    JOIN interactions work ON work.tenant_id = t.tenant_id AND work.id = t.from_interaction_id
    LEFT JOIN queues source ON source.tenant_id = t.tenant_id AND source.id = work.queue_id
    LEFT JOIN queues target ON target.tenant_id = t.tenant_id AND target.id = t.target_queue_id
    LEFT JOIN users sender ON sender.tenant_id = t.tenant_id AND sender.id = t.requested_by_agent_id
    LEFT JOIN users receiver ON receiver.tenant_id = t.tenant_id AND receiver.id = t.target_agent_id
    WHERE t.tenant_id = ${tenantId}::uuid AND t.new_interaction_id IS NOT NULL
      AND (t.from_interaction_id = ANY(${interactionIds}::uuid[])
        OR t.new_interaction_id = ANY(${interactionIds}::uuid[]))`);
  const arrived = new Map(rows.map((row) => [row.to_id, row]));
  const left = new Map(rows.map((row) => [row.from_id, row]));
  return (interactionId) => {
    const from = arrived.get(interactionId);
    const to = left.get(interactionId);
    return {
      transferredFrom: from
        ? { kind: from.kind, agentName: from.from_agent, queueName: from.from_queue }
        : null,
      transferredTo: to ? { kind: to.kind, agentName: to.to_agent, queueName: to.to_queue } : null,
    };
  };
}

/**
 * How often customers got in touch, for rows with an `interaction_id`: the pieces of one transferred call count once.
 * A contact or a billable unit is always counted with this, never with the number of interactions.
 * Nothing reopens work yet; once it does, work with `reopened_from_interaction_id` has to count with its origin here
 * (ADR-023).
 */
export function contactCountSql(tenantId: string, rows: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT count(DISTINCT COALESCE(call.telephony_node_id || ':' || call.call_uuid, counted.interaction_id::text))::int
      AS contacts
    FROM (${rows}) counted
    LEFT JOIN voice_managed_calls call
      ON call.tenant_id = ${tenantId}::uuid AND call.interaction_id = counted.interaction_id`;
}
