/**
 * #1201: flow authoring routes for the Console (ADR-042). The role in the token opens the route; the
 * service reads the role from the database again and only an Admin may change anything.
 */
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
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { BusinessHoursSettings } from './business-hours-settings.js';
import { FlowAuthoring, type FlowActor } from './flow-authoring.js';
import { flowMapped } from './flow-errors.js';

export const FLOW_AUTHORING = Symbol('FLOW_AUTHORING');
export const BUSINESS_HOURS_SETTINGS = Symbol('BUSINESS_HOURS_SETTINGS');

function actorOf(request: AuthenticatedGatewayRequest): FlowActor {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

@Controller('api/v1/flows')
@GatewayRoles('admin', 'supervisor')
export class FlowsController {
  constructor(@Inject(FLOW_AUTHORING) private readonly flows: FlowAuthoring) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return flowMapped(() => this.flows.list(actorOf(request)));
  }

  @Get('options')
  @Header('Cache-Control', 'no-store')
  options(@Req() request: AuthenticatedGatewayRequest) {
    return flowMapped(() => this.flows.options(actorOf(request)));
  }

  @Post()
  @GatewayRoles('admin')
  create(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return flowMapped(() => this.flows.create(actorOf(request), body));
  }

  @Put('entries/:kind/:entryId')
  @GatewayRoles('admin')
  bind(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('kind') kind: string,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.flows.bindEntry(actorOf(request), kind, entryId, body));
  }

  @Get(':flowId')
  @Header('Cache-Control', 'no-store')
  detail(@Req() request: AuthenticatedGatewayRequest, @Param('flowId') flowId: string) {
    return flowMapped(() => this.flows.detail(actorOf(request), flowId));
  }

  @Get(':flowId/runs/summary')
  @Header('Cache-Control', 'no-store')
  runSummary(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return flowMapped(() => this.flows.runSummary(actorOf(request), flowId, query));
  }

  @Get(':flowId/runs')
  @Header('Cache-Control', 'no-store')
  runs(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return flowMapped(() => this.flows.runs(actorOf(request), flowId, query));
  }

  @Get(':flowId/runs/:runId')
  @Header('Cache-Control', 'no-store')
  run(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Param('runId') runId: string,
  ) {
    return flowMapped(() => this.flows.run(actorOf(request), flowId, runId));
  }

  @Patch(':flowId')
  @GatewayRoles('admin')
  update(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.flows.update(actorOf(request), flowId, body));
  }

  @Get(':flowId/versions/:versionId')
  @Header('Cache-Control', 'no-store')
  version(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Param('versionId') versionId: string,
  ) {
    return flowMapped(() => this.flows.version(actorOf(request), flowId, versionId));
  }

  @Put(':flowId/draft')
  @GatewayRoles('admin')
  saveDraft(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.flows.saveDraft(actorOf(request), flowId, body));
  }

  @Post(':flowId/draft')
  @GatewayRoles('admin')
  createDraft(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.flows.createDraft(actorOf(request), flowId, body));
  }

  @Delete(':flowId/draft')
  @GatewayRoles('admin')
  discardDraft(@Req() request: AuthenticatedGatewayRequest, @Param('flowId') flowId: string) {
    return flowMapped(() => this.flows.discardDraft(actorOf(request), flowId));
  }

  @Post(':flowId/publish')
  @GatewayRoles('admin')
  @HttpCode(200)
  publish(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('flowId') flowId: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.flows.publish(actorOf(request), flowId, body));
  }
}

@Controller('api/v1/business-hours')
@GatewayRoles('admin', 'supervisor')
export class BusinessHoursController {
  constructor(@Inject(BUSINESS_HOURS_SETTINGS) private readonly hours: BusinessHoursSettings) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return flowMapped(() => this.hours.list(actorOf(request)));
  }

  @Post()
  @GatewayRoles('admin')
  create(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return flowMapped(() => this.hours.create(actorOf(request), body));
  }

  // #1214: closure sets; declared before `:id` so that `closure-sets` is never read as a schedule id
  @Post('closure-sets')
  @GatewayRoles('admin')
  createClosureSet(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return flowMapped(() => this.hours.createClosureSet(actorOf(request), body));
  }

  @Put('closure-sets/:id')
  @GatewayRoles('admin')
  saveClosureSet(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.hours.saveClosureSet(actorOf(request), id, body));
  }

  @Delete('closure-sets/:id')
  @GatewayRoles('admin')
  @HttpCode(200)
  removeClosureSet(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.hours.removeClosureSet(actorOf(request), id, body));
  }

  @Put(':id')
  @GatewayRoles('admin')
  save(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.hours.save(actorOf(request), id, body));
  }

  @Delete(':id')
  @GatewayRoles('admin')
  @HttpCode(200)
  remove(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.hours.remove(actorOf(request), id, body));
  }
}
