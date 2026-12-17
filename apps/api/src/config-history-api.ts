import { Controller, ForbiddenException, Get, Header, Inject, Query, Req } from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { readConfigHistory } from './config-history.js';

/** #1321 (AM6) */
export const CONFIG_HISTORY_DATABASE = Symbol('CONFIG_HISTORY_DATABASE');

@Controller('api/v1/config-history')
export class ConfigHistoryController {
  constructor(@Inject(CONFIG_HISTORY_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'compliance')
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest, @Query() query: Record<string, unknown>) {
    if (!request.gatewayIdentity) throw new ForbiddenException();
    return readConfigHistory(this.database, request.gatewayIdentity, query);
  }
}
