/**
 * #1073 — the HTTP of WFM W1 (`/api/v1/wfm`)
 *
 * Planning (sites, labor rules, activity types, shift templates, schedules, publish) is for admins, as
 * docs/workforce-management.md §13 says; every signed-in agent, supervisor or admin reads their own published
 * shifts. All rules live in `WfmScheduling` of `@d-contact/wfm`; this file turns HTTP into calls and maps
 * errors to a status. A refused publish answers 409 with the violations that block it.
 * #1202 `WfmRtaController` below adds W3 (planning groups, live board, exceptions) behind `WFM_RTA=on`.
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
  WFM_PLANNER_ROLE,
  WfmError,
  type WfmActor,
  type WfmAdherence,
  type WfmPlanningGroups,
  type WfmRta,
  type WfmScheduling,
  type WfmTimeOff,
} from '@d-contact/wfm';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const WFM_SCHEDULING = Symbol('WFM_SCHEDULING');
export const WFM_TIME_OFF = Symbol('WFM_TIME_OFF');
export const WFM_ADHERENCE = Symbol('WFM_ADHERENCE');
export const WFM_PLANNING_GROUPS = Symbol('WFM_PLANNING_GROUPS');
export const WFM_RTA = Symbol('WFM_RTA');

const logger = new Logger('WfmScheduling');

/** #1202 the realm roles travel with the actor: `wfm_planner` is a token role that `users.role` does not know */
function actorOf(request: AuthenticatedGatewayRequest): WfmActor {
  const identity = request.gatewayIdentity;
  if (!identity) throw new ForbiddenException();
  return { tenantId: identity.tenantId, userId: identity.userId, roles: identity.roles };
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

  /** #1202 name, category, colour and flags of a tenant's own type */
  @Patch('activity-types/:code')
  @GatewayRoles('admin')
  async updateActivityType(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('code') code: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.updateActivityType(actor, code, body));
  }

  /** #1202 who published which version of a schedule */
  @Get('schedules/:scheduleId/publish-history')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async publishHistory(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.publishHistory(actor, scheduleId),
    }));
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

/**
 * #1202 — WFM W3 (`WFM_RTA=on`): planning groups, the live board, alerts and exceptions.
 *
 * Configuring groups is for admins (plan §3); reading them, the board and the exceptions is for the team's
 * Supervisor (their team, checked in the database), an Admin or a planner (`wfm_planner`, everyone).
 */
@Controller('api/v1/wfm')
export class WfmRtaController {
  constructor(
    @Inject(WFM_PLANNING_GROUPS) private readonly groups: WfmPlanningGroups,
    @Inject(WFM_RTA) private readonly rta: WfmRta,
  ) {}

  // ───────── planning groups ─────────

  @Get('planning-groups')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async planningGroups(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.groups.list(actor) }));
  }

  @Post('planning-groups')
  @HttpCode(201)
  @GatewayRoles('admin')
  async createPlanningGroup(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.groups.create(actor, body));
  }

  @Patch('planning-groups/:groupId')
  @GatewayRoles('admin')
  async updatePlanningGroup(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('groupId') groupId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.groups.update(actor, groupId, body));
  }

  /** replaces the queues of the group; `{ queueIds: [] }` */
  @Put('planning-groups/:groupId/queues')
  @GatewayRoles('admin')
  async setPlanningGroupQueues(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('groupId') groupId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.groups.setQueues(actor, groupId, body));
  }

  /** replaces the opening hours; `{ hours: [{ weekday, openLocal, closeLocal }] }` */
  @Put('planning-groups/:groupId/hours')
  @GatewayRoles('admin')
  async setPlanningGroupHours(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('groupId') groupId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.groups.setHours(actor, groupId, body));
  }

  @Get('planning-groups/:groupId/members')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async planningGroupMembers(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('groupId') groupId: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.groups.members(actor, groupId),
    }));
  }

  /** `{ userId, role: PRIMARY | SECONDARY, startDate?, endDate? }` */
  @Post('planning-groups/:groupId/members')
  @HttpCode(201)
  @GatewayRoles('admin')
  async addPlanningGroupMember(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('groupId') groupId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.groups.addMember(actor, groupId, body));
  }

  /** `{ endDate }` ends the membership on that date; `{ endDate: null }` opens it again; a date before the start removes one not started yet */
  @Post('planning-groups/:groupId/members/:memberId/end')
  @HttpCode(200)
  @GatewayRoles('admin')
  async endPlanningGroupMember(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('groupId') groupId: string,
    @Param('memberId') memberId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, async (actor) => ({
      member: await this.groups.endMember(actor, groupId, memberId, body),
    }));
  }

  // ───────── live board ─────────

  @Get('rta')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async board(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('groupId') groupId?: string,
    @Query('teamId') teamId?: string,
  ) {
    return this.run(request, (actor) => this.rta.board(actor, { groupId, teamId }));
  }

  @Get('rta/users/:userId/timeline')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async timeline(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('userId') userId: string,
    @Query('date') date?: string,
  ) {
    return this.run(request, (actor) => this.rta.timeline(actor, userId, date));
  }

  @Get('rta/alerts')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async alerts(@Req() request: AuthenticatedGatewayRequest, @Query('open') open?: string) {
    return this.run(request, async (actor) => ({
      items: await this.rta.alerts(actor, { open }),
    }));
  }

  @Post('rta/alerts/:alertId/acknowledge')
  @HttpCode(200)
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  async acknowledgeAlert(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('alertId') alertId: string,
  ) {
    return this.run(request, (actor) => this.rta.acknowledgeAlert(actor, alertId));
  }

  // ───────── exceptions ─────────

  @Get('rta/exceptions')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async exceptions(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('status') status?: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.rta.exceptions(actor, { from, to, status }),
    }));
  }

  /** records an excused stretch by hand: `{ userId, startUtc, endUtc, reason }` */
  @Post('rta/exceptions')
  @HttpCode(201)
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  async createException(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.rta.createException(actor, body));
  }

  /** `{ status: OPEN | EXCUSED | CONFIRMED, reason? }` */
  @Post('rta/exceptions/:exceptionId/decide')
  @HttpCode(200)
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  async decideException(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('exceptionId') exceptionId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.rta.decideException(actor, exceptionId, body));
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
