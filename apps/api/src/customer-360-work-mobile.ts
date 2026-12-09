import type { Prisma } from '@d-contact/db';
import type { TenantConfigurationCaller } from './tenant-config-identity.js';

/**
 * #1115: D-Phone on a phone may read the customer of the Agent's own call, and nothing else of Cus360.
 *
 * - only the token of the `dphone-mobile` client; every other client keeps its own identity binding
 * - read only: re-authenticate and read the customer of the work item; search, link, edit and command
 *   routes refuse it
 * - per tenant: the plan binding must grant `module_dphone_customer` (fail closed)
 * - the Agent has one identity binding, made for the Workspace client; the phone signs in as the same
 *   Keycloak user, so the binding is checked against the Workspace client instead
 */
export const DPHONE_MOBILE_CLIENT_ID = 'dphone-mobile';
export const MOBILE_CUSTOMER_ENTITLEMENT = 'module_dphone_customer';

export type C360WorkAccess = 'own-customer' | 'full';

export function isMobileCaller(caller: Pick<TenantConfigurationCaller, 'clientId'>): boolean {
  return caller.clientId === DPHONE_MOBILE_CLIENT_ID;
}

/** the client the Agent's identity binding names: the Workspace one when the call comes from the phone */
export function c360WorkspaceClientId(env: NodeJS.ProcessEnv = process.env): string {
  return env.C360_WORK_WORKSPACE_CLIENT_ID || 'agent-desktop';
}

export function c360BindingCaller(caller: TenantConfigurationCaller): TenantConfigurationCaller {
  return isMobileCaller(caller) ? { ...caller, clientId: c360WorkspaceClientId() } : caller;
}

export function mobileCustomerEntitled(
  entitlements: Prisma.JsonValue | Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!entitlements || typeof entitlements !== 'object' || Array.isArray(entitlements))
    return false;
  return entitlements[MOBILE_CUSTOMER_ENTITLEMENT] === true;
}

/** false = the phone may not use Cus360 here: anything beyond its own call's customer, or a tenant without the entitlement */
export async function mobileCustomerAllowed(
  tx: Prisma.TransactionClient,
  tenantId: string,
  access: C360WorkAccess,
): Promise<boolean> {
  if (access !== 'own-customer') return false;
  const binding = await tx.tenantPlanBinding.findUnique({
    where: { tenantId },
    select: { entitlements: true },
  });
  return mobileCustomerEntitled(binding?.entitlements);
}
