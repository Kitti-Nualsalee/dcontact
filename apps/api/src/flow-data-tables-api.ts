/**
 * #1372 6f routes for the data tables flows look up. A Supervisor reads, an Admin changes; the service reads the role
 * from the database again.
 */
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { FlowDataTables, type DataTableActor } from './flow-data-tables.js';
import { flowMapped } from './flow-errors.js';

export const FLOW_DATA_TABLES = Symbol('FLOW_DATA_TABLES');

function actorOf(request: AuthenticatedGatewayRequest): DataTableActor {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

@Controller('api/v1/flow-data-tables')
@GatewayRoles('admin', 'supervisor')
export class FlowDataTablesController {
  constructor(@Inject(FLOW_DATA_TABLES) private readonly tables: FlowDataTables) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return flowMapped(() => this.tables.list(actorOf(request)));
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  detail(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return flowMapped(() => this.tables.detail(actorOf(request), id));
  }

  @Post()
  @GatewayRoles('admin')
  create(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return flowMapped(() => this.tables.create(actorOf(request), body));
  }

  @Put(':id')
  @GatewayRoles('admin')
  update(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.tables.update(actorOf(request), id, body));
  }

  @Delete(':id')
  @GatewayRoles('admin')
  remove(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return flowMapped(() => this.tables.remove(actorOf(request), id));
  }
}
