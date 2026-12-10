import type { Prisma } from '@d-contact/db';
import { keycloakIssuers } from './keycloak-issuers.js';
import type { TenantConfigurationCaller } from './tenant-config-identity.js';

/**
 * #1115: D-Phone on a phone may read the customer of the Agent's own call, and nothing else of Cus360.
 *
 * - only the token of the `dphone-mobile` client; every other client keeps its own identity binding
 * - read only: the customer of a work item still in hand (ACTIVE or WRAPUP), under the phone's own lease
 *   (surface `dphone`); search, link, edit, commands and the HTTP re-authentication refuse it. The phone's
 *   work socket keeps the Cus360 binding of its lease fresh (`auth:connect`/`auth:refresh`), so the app never
 *   re-authenticates over HTTP, which would move the binding under that socket
 * - per tenant: the plan binding must grant `module_dphone_customer` (fail closed)
 * - the Agent has one identity binding, made for the Workspace client; the phone signs in as the same
 *   Keycloak user, so the binding is checked against the Workspace client instead
 * - a phone that signs in over the internet gets a token from the same realm under another public host
 *   (`KEYCLOAK_ADDITIONAL_ISSUERS`); the binding names the primary issuer, so the alias is checked as the primary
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

export function c360BindingCaller(
  caller: TenantConfigurationCaller,
  env: NodeJS.ProcessEnv = process.env,
): TenantConfigurationCaller {
  if (!isMobileCaller(caller)) return caller;
  const issuers = env.KEYCLOAK_ISSUER ? keycloakIssuers(env) : [];
  return {
    ...caller,
    clientId: c360WorkspaceClientId(env),
    issuer: issuers.indexOf(caller.issuer) > 0 ? issuers[0]! : caller.issuer,
  };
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

/** the lease the phone sends must be its own: a phone lease (`dphone`) of the same user, not released */
export async function mobileLeaseHeld(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
  leaseId: string | null,
): Promise<boolean> {
  if (!leaseId) return false;
  const lease = await tx.agentWorkSessionLease.findFirst({
    where: { tenantId, userId, id: leaseId, surface: 'dphone', releasedAt: null },
    select: { id: true },
  });
  return lease !== null;
}
