import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import {
  createDisposition,
  createDispositionSet,
  deleteDispositionSet,
  listDispositions,
  makeDefaultDispositionSet,
  readAgentDispositionChoices,
  saveQueueDispositions,
  updateDisposition,
  updateDispositionSet,
} from './dispositions.js';

/** #AM3 */
export const DISPOSITIONS_DATABASE = Symbol('DISPOSITIONS_DATABASE');

function actor(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return request.gatewayIdentity;
}

const correlation = (request: AuthenticatedGatewayRequest) =>
  request.correlationId ?? 'unavailable';

/** #AM3 the tenant's dispositions, their sets and the queue bindings (Admin edits, Supervisor reads) */
@Controller('api/v1/dispositions')
export class DispositionsController {
  constructor(@Inject(DISPOSITIONS_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return listDispositions(this.database, actor(request));
  }

  @Post()
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  create(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return createDisposition(this.database, actor(request), body, correlation(request));
  }

  @Post('sets')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  createSet(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return createDispositionSet(this.database, actor(request), body, correlation(request));
  }

  @Put('sets/:id')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  updateSet(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return updateDispositionSet(this.database, actor(request), id, body, correlation(request));
  }

  @Delete('sets/:id')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  deleteSet(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return deleteDispositionSet(this.database, actor(request), id, correlation(request));
  }

  @Post('sets/:id/default')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  makeDefault(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return makeDefaultDispositionSet(this.database, actor(request), id, correlation(request));
  }

  @Put('queues/:queueId')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  saveQueue(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('queueId') queueId: string,
    @Body() body: unknown,
  ) {
    return saveQueueDispositions(
      this.database,
      actor(request),
      queueId,
      body,
      correlation(request),
    );
  }

  @Put(':id')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  update(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return updateDisposition(this.database, actor(request), id, body, correlation(request));
  }
}

/** #AM3 the choices an Agent has when closing one piece of work (Workspace, D-Phone, chat close) */
@Controller('api/v1/workspace/agent/interactions')
export class AgentDispositionsController {
  constructor(@Inject(DISPOSITIONS_DATABASE) private readonly database: PrismaClient) {}

  @Get(':interactionId/dispositions')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  choices(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    return readAgentDispositionChoices(this.database, actor(request), interactionId);
  }
}
