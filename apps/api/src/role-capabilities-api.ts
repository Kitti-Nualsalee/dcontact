import { Controller, ForbiddenException, Get, Header, Inject, Optional, Req } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { QM_HUMAN_EVALUATION } from './qm-evaluation-api.js';
import { RECORDING_SUPERVISOR_PLAYBACK } from './recording-api.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import {
  ADD_ON_ROLES,
  BASE_ROLES,
  closedRoutes,
  roleCapabilities,
  type RoleCapability,
} from './role-capabilities.js';

/** #1323 */
export const ROLE_CAPABILITIES_DATABASE = Symbol('ROLE_CAPABILITIES_DATABASE');

export interface RolesView {
  roles: {
    id: string;
    kind: 'base' | 'addOn';
    /** active accounts; `null` for a role that only the sign-in system knows */
    members: number | null;
  }[];
  capabilities: RoleCapability[];
}

@Controller('api/v1/tenant/roles')
export class RoleCapabilitiesController {
  private table: RoleCapability[] | undefined;

  constructor(
    @Inject(ROLE_CAPABILITIES_DATABASE) private readonly database: PrismaClient,
    @Inject(ModulesContainer) private readonly modules: ModulesContainer,
    @Optional() @Inject(QM_HUMAN_EVALUATION) readonly qmHumanEvaluation: boolean = false,
    @Optional()
    @Inject(RECORDING_SUPERVISOR_PLAYBACK)
    readonly supervisorPlayback: boolean = false,
  ) {}

  @Get()
  @GatewayRoles('admin', 'compliance')
  @Header('Cache-Control', 'no-store')
  async read(@Req() request: AuthenticatedGatewayRequest): Promise<RolesView> {
    const identity = request.gatewayIdentity;
    if (!identity) throw new ForbiddenException();
    const counts = await withTenantDatabaseTransaction(
      this.database,
      identity.tenantId,
      async (tx) => {
        if (!identity.roles.includes('compliance')) {
          const user = await tx.user.findFirst({
            where: { id: identity.userId, tenantId: identity.tenantId, isActive: true },
            select: { role: true },
          });
          if (user?.role !== 'ADMIN') throw new ForbiddenException({ code: 'FORBIDDEN' });
        }
        return tx.user.groupBy({
          by: ['role'],
          where: { tenantId: identity.tenantId, isActive: true },
          _count: true,
        });
      },
    );
    // controllers do not change after start
    this.table ??= roleCapabilities(
      [...this.modules.values()].flatMap((module) =>
        [...module.controllers.values()].flatMap(({ metatype }) =>
          typeof metatype === 'function'
            ? [metatype as Parameters<typeof roleCapabilities>[0][number]]
            : [],
        ),
      ),
      closedRoutes(this),
    );
    return {
      roles: [
        ...BASE_ROLES.map((id) => ({
          id,
          kind: 'base' as const,
          members: counts.find((row) => row.role === id.toUpperCase())?._count ?? 0,
        })),
        ...ADD_ON_ROLES.map((id) => ({ id, kind: 'addOn' as const, members: null })),
      ],
      capabilities: this.table,
    };
  }
}
