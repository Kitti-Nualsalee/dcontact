/**
 * #1164 (ADR-040): `GET /api/v1/me/capabilities` tells a client what the signed-in user may do, so D-Phone no longer
 * infers "no customer work" from `404 AGENT_NOT_FOUND`.
 * - `customerWork`: the user may hold a work-session lease (role `agent` and an active `users.role = 'AGENT'`)
 * - `phone`: the user may use Phone (role `phone.use`, the tenant has `module_phone`, the user is active)
 * Either role may ask; a user with neither is refused by the gateway like any other route.
 */
import { Controller, ForbiddenException, Get, Header, Inject, Req } from '@nestjs/common';
import { withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { PHONE_DATABASE, PHONE_ROLE, phoneEnabled } from './phone-api.js';

export interface MeCapabilities {
  customerWork: boolean;
  phone: boolean;
}

@Controller('api/v1/me/capabilities')
export class MeCapabilitiesController {
  constructor(@Inject(PHONE_DATABASE) private readonly database: PrismaClient) {}

  @Header('Cache-Control', 'no-store')
  @GatewayRoles('agent', PHONE_ROLE)
  @Get()
  async read(@Req() request: AuthenticatedGatewayRequest): Promise<MeCapabilities> {
    const identity = request.gatewayIdentity;
    if (!identity) throw new ForbiddenException();
    const { tenantId, userId, roles } = identity;
    const { user, phoneTenant } = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      async (tx) => {
        const binding = await tx.tenantPlanBinding.findUnique({
          where: { tenantId },
          select: { entitlements: true },
        });
        const row = await tx.user.findFirst({
          where: { tenantId, id: userId, isActive: true },
          select: { role: true },
        });
        return { user: row, phoneTenant: phoneEnabled(binding?.entitlements) };
      },
    );
    return {
      customerWork: roles.includes('agent') && user?.role === 'AGENT',
      phone: roles.includes(PHONE_ROLE) && phoneTenant && user !== null,
    };
  }
}
