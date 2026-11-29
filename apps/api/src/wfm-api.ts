/**
 * #1073 — the HTTP of WFM W1 (`/api/v1/wfm`)
 *
 * Planning (sites, labor rules, activity types, shift templates, schedules, publish) is for admins, as
 * docs/workforce-management.md §13 says; every signed-in agent, supervisor or admin reads their own published
 * shifts. All rules live in `WfmScheduling` of `@d-contact/wfm`; this file turns HTTP into calls and maps
 * errors to a status. A refused publish answers 409 with the violations that block it.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  WfmError,
  type WfmActor,
  type WfmAdherence,
  type WfmScheduling,
  type WfmTimeOff,
} from '@d-contact/wfm';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const WFM_SCHEDULING = Symbol('WFM_SCHEDULING');
export const WFM_TIME_OFF = Symbol('WFM_TIME_OFF');
export const WFM_ADHERENCE = Symbol('WFM_ADHERENCE');

const logger = new Logger('WfmScheduling');

function actorOf(request: AuthenticatedGatewayRequest): WfmActor {
  const identity = request.gatewayIdentity;
  if (!identity) throw new ForbiddenException();
  return { tenantId: identity.tenantId, userId: identity.userId };
}

/** maps a WFM error to HTTP with a code and correlationId so the client can decide */
export function wfmHttpError(error: unknown, correlationId?: string): HttpException {
  if (error instanceof HttpException) return error;
  if (error instanceof WfmError) {
    const body = {
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
      ...(error.violations ? { violations: error.violations } : {}),
      ...(correlationId ? { correlationId } : {}),
    };
    switch (error.kind) {
      case 'INVALID':
        return new BadRequestException(body);
      case 'FORBIDDEN':
        return new ForbiddenException(body);
      case 'NOT_FOUND':
        return new NotFoundException(body);
      case 'CONFLICT':
        return new ConflictException(body);
    }
  }
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  // the name and the database/driver code only (e.g. P2028 timeout): never the message, which may hold data
  logger.error({
    event: 'wfm_request_failed',
    correlationId,
    name: error instanceof Error ? error.name : typeof error,
    ...(code ? { code } : {}),
  });
  return new InternalServerErrorException({
    code: 'WFM_REQUEST_FAILED',
    ...(correlationId ? { correlationId } : {}),
  });
}

@Controller('api/v1/wfm')
export class WfmController {
  constructor(
    @Inject(WFM_SCHEDULING) private readonly wfm: WfmScheduling,
    @Inject(WFM_TIME_OFF) private readonly timeOff: WfmTimeOff,
    @Inject(WFM_ADHERENCE) private readonly adherence: WfmAdherence,
  ) {}

  // ───────── #1080 adherence: computed by the WFM service, read here ─────────

  @Get('my-adherence')
  @GatewayRoles('agent', 'supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async myAdherence(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.adherence.myDays(actor) }));
  }

  @Get('adherence')
  @GatewayRoles('supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async teamAdherence(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.adherence.teamDays(actor, { from, to }),
    }));
  }

  @Get('adherence-settings')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async adherenceSettings(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, (actor) => this.adherence.settings(actor));
  }

  @Put('adherence-settings')
  @GatewayRoles('admin')
  async saveAdherenceSettings(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.adherence.saveSettings(actor, body));
  }

  // ───────── #1080 time off: own requests (agents and supervisors ask; admins only read) ─────────

  @Get('time-off-types')
  @GatewayRoles('agent', 'supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async timeOffTypes(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.timeOff.listTypes(actor) }));
  }

  @Post('time-off-types')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createTimeOffType(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.timeOff.createType(actor, body));
  }

  @Patch('time-off-types/:code')
  @GatewayRoles('admin')
  async setTimeOffTypeActive(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('code') code: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.timeOff.setTypeActive(actor, code, body));
  }

  @Get('my-time-off')
  @GatewayRoles('agent', 'supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async myTimeOff(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.timeOff.myRequests(actor) }));
  }

  @Post('my-time-off')
  @HttpCode(201)
  @GatewayRoles('agent', 'supervisor')
  async requestTimeOff(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.timeOff.request(actor, body));
  }

  @Post('my-time-off/:timeOffId/cancel')
  @HttpCode(200)
  @GatewayRoles('agent', 'supervisor')
  async cancelTimeOff(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('timeOffId') timeOffId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.timeOff.cancel(actor, timeOffId, body));
  }

  // ───────── #1080 time off: deciding (the team's Supervisor or an Admin, checked in the database) ─────────

  @Get('time-off-requests')
  @GatewayRoles('supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async timeOffRequests(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('status') status?: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.timeOff.listForDecision(actor, status),
    }));
  }

  @Post('time-off-requests/:timeOffId/approve')
  @HttpCode(200)
  @GatewayRoles('supervisor', 'admin')
  async approveTimeOff(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('timeOffId') timeOffId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.timeOff.decide(actor, timeOffId, 'APPROVED', body));
  }

  @Post('time-off-requests/:timeOffId/reject')
  @HttpCode(200)
  @GatewayRoles('supervisor', 'admin')
  async rejectTimeOff(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('timeOffId') timeOffId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.timeOff.decide(actor, timeOffId, 'REJECTED', body));
  }

  /** the caller's own published shifts, now to four weeks ahead */
  @Get('my-shifts')
  @GatewayRoles('agent', 'supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async myShifts(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.myShifts(actor),
      serverTime: new Date().toISOString(),
    }));
  }

  @Get('labor-rule-sets')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async laborRuleSets(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.wfm.listLaborRuleSets(actor) }));
  }

  @Post('labor-rule-sets')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createLaborRuleSet(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.wfm.createLaborRuleSet(actor, body));
  }

  @Patch('labor-rule-sets/:laborRuleSetId')
  @GatewayRoles('admin')
  async updateLaborRuleSet(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('laborRuleSetId') laborRuleSetId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.updateLaborRuleSet(actor, laborRuleSetId, body));
  }

  @Get('sites')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async sites(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.wfm.listSites(actor) }));
  }

  @Post('sites')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createSite(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.wfm.createSite(actor, body));
  }

  @Patch('sites/:siteId')
  @GatewayRoles('admin')
  async updateSite(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('siteId') siteId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.updateSite(actor, siteId, body));
  }

  @Get('activity-types')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async activityTypes(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.wfm.listActivityTypes(actor) }));
  }

  @Post('activity-types')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createActivityType(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.wfm.createActivityType(actor, body));
  }

  @Get('sites/:siteId/shift-templates')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async shiftTemplates(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('siteId') siteId: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.listShiftTemplates(actor, siteId),
    }));
  }

  @Post('shift-templates')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createShiftTemplate(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.wfm.createShiftTemplate(actor, body));
  }

  @Patch('shift-templates/:templateId')
  @GatewayRoles('admin')
  async updateShiftTemplate(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('templateId') templateId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.updateShiftTemplate(actor, templateId, body));
  }

  /** the rows of the schedule grid */
  @Get('agents')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async agents(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.listAssignableAgents(actor),
    }));
  }

  @Get('schedules')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async schedules(@Req() request: AuthenticatedGatewayRequest, @Query('siteId') siteId?: string) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.listSchedules(actor, siteId),
    }));
  }

  @Post('schedules')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createSchedule(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.wfm.createSchedule(actor, body));
  }

  /** the schedule with its assignments and the rules they break right now */
  @Get('schedules/:scheduleId')
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  async schedule(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
  ) {
    return this.run(request, (actor) => this.wfm.getSchedule(actor, scheduleId));
  }

  /** paints cells of the grid; `templateId: null` clears a cell */
  @Put('schedules/:scheduleId/assignments')
  @GatewayRoles('admin')
  async setAssignments(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.setAssignments(actor, scheduleId, body));
  }

  @Post('schedules/:scheduleId/publish')
  @HttpCode(200)
  @GatewayRoles('admin')
  async publish(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.publish(actor, scheduleId, body));
  }

  private async run<T>(
    request: AuthenticatedGatewayRequest,
    work: (actor: WfmActor) => Promise<T>,
  ): Promise<T> {
    try {
      return await work(actorOf(request));
    } catch (error) {
      throw wfmHttpError(error, request.correlationId);
    }
  }
}
