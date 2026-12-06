import type { Prisma } from '@d-contact/db';

export async function canUseInternalChat(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
): Promise<boolean> {
  const binding = await tx.tenantPlanBinding.findUnique({
    where: { tenantId },
    select: { entitlements: true },
  });
  if (!internalChatEnabled(binding?.entitlements)) return false;
  return Boolean(
    await tx.user.findFirst({
      where: { tenantId, id: userId, isActive: true },
      select: { id: true },
    }),
  );
}

export function internalChatEnabled(
  entitlements: Prisma.JsonValue | Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!entitlements || typeof entitlements !== 'object' || Array.isArray(entitlements))
    return false;
  return entitlements.module_collab === true;
}
