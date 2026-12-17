import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import {
  InboundBlocksError,
  addInboundBlock,
  readInboundBlocks,
  removeInboundBlock,
  type InboundBlocksErrorCode,
} from './inbound-blocks.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const INBOUND_BLOCKS_DATABASE = Symbol('INBOUND_BLOCKS_DATABASE');

const STATUS: Record<InboundBlocksErrorCode, number> = {
  VALIDATION_FAILED: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  TOO_BROAD: 400,
  DUPLICATE: 409,
  LIMIT_REACHED: 409,
};

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof InboundBlocksError)) throw error;
    throw new HttpException(
      { error: { code: error.code, ...(error.field ? { field: error.field } : {}) } },
      STATUS[error.code],
    );
  }
}

function actorOf(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

const correlationOf = (request: AuthenticatedGatewayRequest) =>
  request.correlationId ?? 'unavailable';

/** #1327 (AM8) the tenant's block list for incoming calls: the Admin edits, the Supervisor reads */
@Controller('api/v1/inbound-blocks')
export class InboundBlocksController {
  constructor(@Inject(INBOUND_BLOCKS_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest) {
    return mapped(() => readInboundBlocks(this.database, actorOf(request)));
  }

  @Post()
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  add(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return mapped(() =>
      addInboundBlock(this.database, actorOf(request), body, correlationOf(request)),
    );
  }

  @Delete(':ruleId')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  remove(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
  ) {
    return mapped(() =>
      removeInboundBlock(this.database, actorOf(request), ruleId, correlationOf(request)),
    );
  }
}
