import type { Prisma } from '@d-contact/db';

/** From the request until the second Agent is let go; with RETURNING the customer is already on the way back. */
const ASKED = ['REQUESTED', 'RINGING', 'TALKING', 'COMPLETING'];
/** The same, once that Agent has answered */
const ANSWERED = ['TALKING', 'COMPLETING'];

/**
 * #1267 (ADR-043): the open request of a colleague to talk to this Agent before a transfer.
 *
 * The Agent has no interaction until the customer is theirs, so everything that asks "does this Agent have work in
 * hand?" of `interactions` has to ask this too.
 */
export function openConsultOf(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  agentId: string,
  { id, answered = false }: { id?: string; answered?: boolean } = {},
) {
  return transaction.voiceTransfer.findFirst({
    where: {
      tenantId,
      targetAgentId: agentId,
      kind: 'CONSULT',
      endedAt: null,
      status: { in: answered ? ANSWERED : ASKED },
      ...(id ? { id } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      status: true,
      note: true,
      requestedByAgentId: true,
      fromInteractionId: true,
      consultLegUuid: true,
    },
  });
}
