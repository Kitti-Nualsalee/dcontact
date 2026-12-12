import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import type { PeopleTelephonyNode } from './tenant-people-infrastructure.js';
import type { TenantPeopleDisablePort } from './tenant-people-disable-keycloak.js';
import type { TenantPeopleAccountPort } from './tenant-people-account-keycloak.js';

export const TENANT_PEOPLE_READINESS = Symbol('TENANT_PEOPLE_READINESS');
export interface TenantPeopleReadiness {
  isReady(tenantId: string): Promise<boolean>;
  canReconcileInvitation?(tenantId: string): Promise<boolean>;
  canResendInvitation?(tenantId: string): Promise<boolean>;
  canDisable?(tenantId: string): Promise<boolean>;
  disablePortForTenant?(tenantId: string): TenantPeopleDisablePort | undefined;
  /** #998 1B/2: rename the display name and re-enable an account */
  canChangeAccount?(tenantId: string): Promise<boolean>;
  accountPortForTenant?(tenantId: string): TenantPeopleAccountPort | undefined;
  nodesForTenant?(tenantId: string): readonly PeopleTelephonyNode[];
  /** #1164: People may invite a Phone-only employee (EMPLOYEE) */
  canInviteEmployee?(tenantId: string): Promise<boolean>;
}

export interface TenantPeopleIdentityReadiness {
  isReady(tenantId: string): Promise<boolean>;
  isEmployeeReady?(tenantId: string): Promise<boolean>;
}

export class DatabaseTenantPeopleReadiness implements TenantPeopleReadiness {
  constructor(
    private readonly worker: PrismaClient,
    private readonly identities: ReadonlyMap<string, TenantPeopleIdentityReadiness>,
  ) {}

  async isReady(tenantId: string): Promise<boolean> {
    const identity = this.identities.get(tenantId);
    if (!identity) return false;
    try {
      const allowed = await withTenantDatabaseTransaction(
        this.worker,
        tenantId,
        async (transaction) => {
          const rows = await transaction.$queryRaw<{ ready: boolean }[]>`
          SELECT (
            running.rolname='dcontact_tenant_people_worker' AND NOT running.rolsuper AND NOT running.rolbypassrls AND NOT running.rolcanlogin
            AND principal.rolcanlogin AND NOT principal.rolsuper AND NOT principal.rolbypassrls AND NOT principal.rolinherit
            AND EXISTS(SELECT 1 FROM tenant_people_worker_bindings b WHERE b.tenant_id=${tenantId}::uuid AND b.database_principal=session_user AND b.enabled)
            AND NOT EXISTS(SELECT 1 FROM pg_auth_members membership WHERE membership.member IN (running.oid,principal.oid) AND membership.roleid<>running.oid)
          ) AS ready FROM pg_roles running,pg_roles principal WHERE running.rolname=current_user AND principal.rolname=session_user`;
          return rows[0]?.ready === true;
        },
      );
      return allowed && (await identity.isReady(tenantId));
    } catch {
      return false;
    }
  }

  async canInviteEmployee(tenantId: string): Promise<boolean> {
    const identity = this.identities.get(tenantId);
    if (!identity?.isEmployeeReady) return false;
    try {
      return (await this.isReady(tenantId)) && (await identity.isEmployeeReady(tenantId));
    } catch {
      return false;
    }
  }
}
