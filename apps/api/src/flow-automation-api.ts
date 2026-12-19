/**
 * #1331 routes for the endpoints and participants flows reach outside through. A Supervisor reads, an
 * Admin changes; the service reads the role from the database again.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { FlowAutomation, type AutomationActor } from './flow-automation.js';
import { flowMapped } from './flow-errors.js';

export const FLOW_AUTOMATION = Symbol('FLOW_AUTOMATION');

function actorOf(request: AuthenticatedGatewayRequest): AutomationActor {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

@Controller('api/v1/flow-automation')
@GatewayRoles('admin', 'supervisor')
export class FlowAutomationController {
  constructor(@Inject(FLOW_AUTOMATION) private readonly automation: FlowAutomation) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return flowMapped(() => this.automation.list(actorOf(request)));
  }

  @Post('connections')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  createConnection(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return flowMapped(() => this.automation.createConnection(actorOf(request), body));
  }

  @Patch('connections/:id')
  @GatewayRoles('admin')
  updateConnection(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.automation.updateConnection(actorOf(request), id, body));
  }

  @Post('connections/:id/secret')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  rotateSecret(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.automation.rotateSecret(actorOf(request), id, body));
  }

  @Post('participants')
  @GatewayRoles('admin')
  createParticipant(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return flowMapped(() => this.automation.createParticipant(actorOf(request), body));
  }

  @Patch('participants/:id')
  @GatewayRoles('admin')
  updateParticipant(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.automation.updateParticipant(actorOf(request), id, body));
  }
}
