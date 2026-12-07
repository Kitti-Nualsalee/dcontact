import type { Prisma } from '@d-contact/db';
import type { CaseCustomerAccess } from './agent-cases-api.js';

/**
 * whether the Agent's team may see this customer now (Customer 360 WORK or VIEW, as cases and callbacks). No team =
 * no; a database error is thrown, because the transaction is unusable after it
 */
export async function agentSeesCustomer(
  transaction: Prisma.TransactionClient,
  access: CaseCustomerAccess,
  agent: { tenantId: string; userId: string },
  contactId: string,
): Promise<boolean> {
  const user = await transaction.user.findFirst({
    where: { tenantId: agent.tenantId, id: agent.userId, role: 'AGENT', isActive: true },
    select: { teamId: true },
  });
  if (!user?.teamId) return false;
  return access(transaction, { ...agent, role: 'AGENT', teamId: user.teamId }, contactId);
}
