/**
 * #1073 — the HTTP of WFM W1 (`/api/v1/wfm`)
 *
 * Planning (sites, labor rules, activity types, shift templates, schedules, publish) is for admins, as
 * docs/workforce-management.md §13 says; every signed-in agent, supervisor or admin reads their own published
 * shifts. All rules live in `WfmScheduling` of `@d-contact/wfm`; this file turns HTTP into calls and maps
 * errors to a status. A refused publish answers 409 with the violations that block it.
 * #1202 `WfmRtaController` below adds W3 (planning groups, live board, exceptions) behind `WFM_RTA=on`.
 * #1222 `WfmForecastController` adds W4 (history, special days, profiles, forecasts) behind `WFM_FORECAST=on`.
 * #1278 `WfmIntradayController` adds the intraday page (W5) behind `WFM_INTRADAY=on`.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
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
  HISTORY_IMPORT_MAX_BYTES,
  WFM_PLANNER_ROLE,
  WfmError,
  type WfmActor,
  type WfmAdherence,
  type WfmForecasting,
  type WfmIntraday,
  type WfmPlanningGroups,
  type WfmRta,
  type WfmScheduling,
  type WfmTimeOff,
} from '@d-contact/wfm';
import type { IncomingMessage } from 'node:http';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const WFM_SCHEDULING = Symbol('WFM_SCHEDULING');
export const WFM_TIME_OFF = Symbol('WFM_TIME_OFF');
export const WFM_ADHERENCE = Symbol('WFM_ADHERENCE');
export const WFM_PLANNING_GROUPS = Symbol('WFM_PLANNING_GROUPS');
export const WFM_RTA = Symbol('WFM_RTA');
export const WFM_FORECASTING = Symbol('WFM_FORECASTING');
export const WFM_INTRADAY = Symbol('WFM_INTRADAY');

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
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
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
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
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
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async agents(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.listAssignableAgents(actor),
    }));
  }

  @Get('schedules')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async schedules(@Req() request: AuthenticatedGatewayRequest, @Query('siteId') siteId?: string) {
    return this.run(request, async (actor) => ({
      items: await this.wfm.listSchedules(actor, siteId),
    }));
  }

  @Post('schedules')
  @HttpCode(201)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async createSchedule(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.wfm.createSchedule(actor, body));
  }

  /** the schedule with its assignments and the rules they break right now */
  @Get('schedules/:scheduleId')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async schedule(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
  ) {
    return this.run(request, (actor) => this.wfm.getSchedule(actor, scheduleId));
  }

  /** paints cells of the grid; `templateId: null` clears a cell */
  @Put('schedules/:scheduleId/assignments')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async setAssignments(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.wfm.setAssignments(actor, scheduleId, body));
  }

  @Post('schedules/:scheduleId/publish')
  @HttpCode(200)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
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

/**
 * #1222 the body of a history import, read from the request stream: `text/csv` only, at most 2 MiB. No parser
 * of the application reads this content type, so the stream is still whole here.
 */
export async function readCsvBody(
  request: IncomingMessage,
  maxBytes = HISTORY_IMPORT_MAX_BYTES,
): Promise<Buffer> {
  const type = String(request.headers['content-type'] ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  if (type !== 'text/csv') throw new WfmError('HISTORY_FILE_INVALID', 'contentType');
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > maxBytes) throw new WfmError('HISTORY_FILE_INVALID', 'size');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > maxBytes) {
      request.destroy();
      throw new WfmError('HISTORY_FILE_INVALID', 'size');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * #1222 — WFM W4 (`WFM_FORECAST=on`): interval statistics, history imports, special days, forecast profiles,
 * forecasts and their staffing. Creating and changing forecasts is for planners and admins (plan §3).
 */
@Controller('api/v1/wfm')
export class WfmForecastController {
  constructor(@Inject(WFM_FORECASTING) private readonly forecasting: WfmForecasting) {}

  // ───────── history ─────────

  @Get('interval-stats')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async intervalStats(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('groupId') groupId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.run(request, (actor) =>
      this.forecasting.listIntervalStats(actor, { groupId, from, to }),
    );
  }

  /** `Content-Type: text/csv`, `?groupId=` */
  @Post('history-imports')
  @HttpCode(201)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async importHistory(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('groupId') groupId?: string,
  ) {
    return this.run(request, async (actor) =>
      this.forecasting.importHistory(actor, groupId, await readCsvBody(request)),
    );
  }

  @Get('history-imports')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async historyImports(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('groupId') groupId?: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.forecasting.listImports(actor, groupId),
    }));
  }

  // ───────── special days ─────────

  @Get('special-days')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async specialDays(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('groupId') groupId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.run(request, async (actor) => ({
      items: await this.forecasting.listSpecialDays(actor, { groupId, from, to }),
    }));
  }

  @Post('special-days')
  @HttpCode(201)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async createSpecialDay(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.forecasting.createSpecialDay(actor, body));
  }

  @Patch('special-days/:specialDayId')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async updateSpecialDay(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('specialDayId') specialDayId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) =>
      this.forecasting.updateSpecialDay(actor, specialDayId, body),
    );
  }

  /** `{ expectedVersion }` in the body */
  @Delete('special-days/:specialDayId')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async deleteSpecialDay(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('specialDayId') specialDayId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) =>
      this.forecasting.deleteSpecialDay(actor, specialDayId, body),
    );
  }

  // ───────── profiles ─────────

  @Get('forecast-profiles')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async profiles(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      items: await this.forecasting.listProfiles(actor),
    }));
  }

  @Post('forecast-profiles')
  @HttpCode(201)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async createProfile(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.forecasting.createProfile(actor, body));
  }

  @Patch('forecast-profiles/:profileId')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async updateProfile(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('profileId') profileId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.forecasting.updateProfile(actor, profileId, body));
  }

  // ───────── forecasts ─────────

  @Get('forecasts')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async forecasts(@Req() request: AuthenticatedGatewayRequest, @Query('groupId') groupId?: string) {
    return this.run(request, async (actor) => ({
      items: await this.forecasting.list(actor, { groupId }),
    }));
  }

  @Post('forecasts')
  @HttpCode(201)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async createForecast(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.forecasting.create(actor, body));
  }

  @Get('forecasts/:forecastId')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async forecast(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
  ) {
    return this.run(request, (actor) => this.forecasting.get(actor, forecastId));
  }

  /** the staffing rows under a schedule: required people from the IN_USE forecasts against the planned ones */
  @Get('schedules/:scheduleId/staffing')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async scheduleStaffing(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('scheduleId') scheduleId: string,
  ) {
    return this.run(request, (actor) => this.forecasting.scheduleStaffing(actor, scheduleId));
  }

  /** the report "forecast against actual" over the days that have passed */
  @Get('forecasts/:forecastId/accuracy')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async accuracy(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
  ) {
    return this.run(request, (actor) => this.forecasting.accuracy(actor, forecastId));
  }

  @Get('forecasts/:forecastId/requirements')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async requirements(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
  ) {
    return this.run(request, (actor) => this.forecasting.requirements(actor, forecastId));
  }

  @Patch('forecasts/:forecastId')
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async updateForecast(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.forecasting.update(actor, forecastId, body));
  }

  @Post('forecasts/:forecastId/run')
  @HttpCode(200)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async runForecast(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.forecasting.rerun(actor, forecastId, body));
  }

  @Post('forecasts/:forecastId/intervals')
  @HttpCode(200)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async editIntervals(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.forecasting.editIntervals(actor, forecastId, body));
  }

  @Post('forecasts/:forecastId/bulk-edit')
  @HttpCode(200)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async bulkEdit(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.forecasting.bulkEdit(actor, forecastId, body));
  }

  /** `{ expectedVersion, status: READY | IN_USE | ARCHIVED }` */
  @Post('forecasts/:forecastId/status')
  @HttpCode(200)
  @GatewayRoles('admin', WFM_PLANNER_ROLE)
  async setStatus(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('forecastId') forecastId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.forecasting.setStatus(actor, forecastId, body));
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
 * #1278 — WFM W5 slice one (`WFM_INTRADAY=on`): today of a planning group against its forecast, read only. For the
 * Supervisor of someone in the group (checked in the database), an Admin or a planner.
 */
@Controller('api/v1/wfm')
export class WfmIntradayController {
  constructor(@Inject(WFM_INTRADAY) private readonly intraday: WfmIntraday) {}

  /** the planning groups the caller may open */
  @Get('intraday/groups')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async groups(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({ items: await this.intraday.groups(actor) }));
  }

  @Get('intraday')
  @GatewayRoles('supervisor', 'admin', WFM_PLANNER_ROLE)
  @Header('Cache-Control', 'no-store')
  async today(@Req() request: AuthenticatedGatewayRequest, @Query('groupId') groupId?: string) {
    return this.run(request, (actor) => this.intraday.today(actor, { groupId }));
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
