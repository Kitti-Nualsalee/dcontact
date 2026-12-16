import type { Prisma } from '@prisma/client';

/**
 * The work a call is in now (ADR-043). A transferred call has one interaction per Agent under the same UUID: the last
 * segment is the one that has not ended, or the latest when all have, because a new one starts only after the one
 * before it ended. A call of a legacy queue has no segments and is found by `external_id`.
 */
export async function findCallInteractionId(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  call: { callUuid: string; telephonyNodeId: string },
): Promise<string | null> {
  const segment = await transaction.voiceManagedCall.findFirst({
    where: { tenantId, telephonyNodeId: call.telephonyNodeId, callUuid: call.callUuid },
    orderBy: { segment: 'desc' },
    select: { interactionId: true },
  });
  if (segment) return segment.interactionId;
  const interaction = await transaction.interaction.findFirst({
    where: { tenantId, externalId: call.callUuid, channel: 'VOICE' },
    select: { id: true },
  });
  return interaction?.id ?? null;
}
