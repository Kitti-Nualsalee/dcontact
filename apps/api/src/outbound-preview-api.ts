/**
 * #1086 — the HTTP of outbound preview dialing
 *
 * - `/api/v1/outbound/preview-campaigns` (Console): a Supervisor manages the campaigns of their team, an Admin of
 *   every team; customers are picked from Customer 360 by id
 * - `/api/v1/workspace/agent/preview` (Workspace): an Agent takes the next record of their team, skips it with a
 *   reason or calls it
 *
 * All writes go through `PreviewCampaigns` of `@d-contact/dialer`; this file turns HTTP into commands, asks Contact
 * Governance with the campaign's purpose (CG4-REG02) and maps errors to a status. A customer's name and numbers are
 * shown only while the campaign's owner team has WORK or VIEW permission on that customer in Customer 360 (the same
 * rule as callbacks and cases); without it the Agent may still call the record, by an opaque number id.
 */
import { randomUUID } from 'node:crypto';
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
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { type Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  PreviewCampaigns,
  PreviewError,
  type HeldRecordView,
  type PreviewActor,
  type PreviewCallPort,
  type PreviewCustomerAccess,
  type PreviewDecider,
  type RecordView,
  type SettleReservation,
} from '@d-contact/dialer';
import { ManagedCallbackError, startManagedCallback } from '@d-contact/router';
import { agentSeesCustomer } from './customer-visibility.js';
import { customer360Access, type CaseCustomerAccess } from './agent-cases-api.js';
import type { CallbackGovernance } from './agent-callbacks-api.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const OUTBOUND_PREVIEW = Symbol('OUTBOUND_PREVIEW');
export const OUTBOUND_PREVIEW_DATABASE = Symbol('OUTBOUND_PREVIEW_DATABASE');
export const OUTBOUND_PREVIEW_GOVERNANCE = Symbol('OUTBOUND_PREVIEW_GOVERNANCE');
export const OUTBOUND_PREVIEW_CUSTOMER_ACCESS = Symbol('OUTBOUND_PREVIEW_CUSTOMER_ACCESS');
export const OUTBOUND_PREVIEW_SOURCE = 'OUTBOUND_PREVIEW';

const logger = new Logger('OutboundPreview');

function errorSummary(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  return { name: error instanceof Error ? error.name : typeof error, ...(code ? { code } : {}) };
}

function actorOf(request: AuthenticatedGatewayRequest): PreviewActor {
  const identity = request.gatewayIdentity;
  if (!identity) throw new ForbiddenException();
  return { tenantId: identity.tenantId, userId: identity.userId };
}

/** maps a Dialer error to HTTP with a code and correlationId so the client can decide */
export function previewHttpError(error: unknown, correlationId?: string): HttpException {
  if (error instanceof HttpException) return error;
  if (error instanceof PreviewError) {
    const body = {
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
      ...(correlationId ? { correlationId } : {}),
    };
    switch (error.kind) {
      case 'FORBIDDEN':
        return new ForbiddenException(body);
      case 'INVALID':
        return new BadRequestException(body);
      case 'NOT_FOUND':
        return new NotFoundException(body);
      case 'CONFLICT':
        return new ConflictException(body);
    }
  }
  logger.error({ event: 'outbound_preview.request_failed', correlationId, ...errorSummary(error) });
  return new InternalServerErrorException({
    code: 'PREVIEW_REQUEST_FAILED',
    ...(correlationId ? { correlationId } : {}),
  });
}

/**
 * Contact Governance for a preview call: channel VOICE, the purpose the campaign was created with. The reservation
 * is kept while the call runs; the background round confirms it when the Agent's call was answered, or gives it back
 */
export function previewGovernanceDecider(
  governance: CallbackGovernance,
  tenantId: string,
): PreviewDecider {
  return async (request) => {
    const outcome = await governance.authorizeAndReserve(tenantId, {
      channel: 'VOICE',
      purpose: request.purpose,
      source: OUTBOUND_PREVIEW_SOURCE,
      sourceId: request.recordId,
      // a fresh key per attempt: a record is called again after a gap and each call is its own contact
      actionKey: `outbound-preview-dial:${request.recordId}:${randomUUID()}`,
      policyVersion: 1,
      contactId: request.contactId,
      identityId: request.identityId,
    });
    return {
      decision: outcome.decision,
      decisionId: outcome.decisionId,
      reasonCode: outcome.reasonCode,
      ...(outcome.nextEligibleAt ? { nextEligibleAt: outcome.nextEligibleAt } : {}),
      ...(outcome.reservationId ? { reservationId: outcome.reservationId } : {}),
    };
  };
}

export function previewSettle(governance: CallbackGovernance, tenantId: string): SettleReservation {
  return async (reservationId, placed) => {
    await governance.changeReservationState(
      tenantId,
      reservationId,
      placed ? 'CONFIRM' : 'RELEASE',
    );
  };
}

/** a number the viewer may not see is still callable: it keeps its id and loses its value */
export type AgentPreviewRecord = Omit<HeldRecordView, 'contactName' | 'numbers'> & {
  contactName: string | null;
  numbers: (Omit<HeldRecordView['numbers'][number], 'value'> & { value: string | null })[];
  customerVisible: boolean;
};

export type ConsolePreviewRecord = RecordView & {
  contactName: string | null;
  customerVisible: boolean;
};

abstract class PreviewHttp {
  protected readonly customerAccess: CaseCustomerAccess;

  constructor(
    protected readonly preview: PreviewCampaigns,
    protected readonly database: PrismaClient,
    customerAccess?: CaseCustomerAccess,
  ) {
    this.customerAccess = customerAccess ?? customer360Access;
  }

  protected async run<T>(
    request: AuthenticatedGatewayRequest,
    work: (actor: PreviewActor) => Promise<T>,
  ): Promise<T> {
    try {
      return await work(actorOf(request));
    } catch (error) {
      throw previewHttpError(error, request.correlationId);
    }
  }

  /**
   * names of the customers the campaign's owner team may see now; failing to check hides them all (fail closed).
   * The team is the campaign's, so the Console shows what the team's Agents will see
   */
  protected async visibleNames(
    tenantId: string,
    teamId: string,
    contactIds: string[],
    correlationId?: string,
  ): Promise<Map<string, string | null>> {
    const visible = new Map<string, string | null>();
    const unique = [...new Set(contactIds)];
    if (!unique.length) return visible;
    try {
      await withTenantDatabaseTransaction(
        this.database,
        tenantId,
        async (transaction) => {
          const actor = { tenantId, userId: '', role: 'AGENT' as const, teamId };
          const allowed: string[] = [];
          for (const contactId of unique)
            if (await this.customerAccess(transaction, actor, contactId)) allowed.push(contactId);
          if (!allowed.length) return;
          const contacts = await transaction.contact.findMany({
            where: { id: { in: allowed } },
            select: { id: true, displayName: true },
          });
          for (const contact of contacts) visible.set(contact.id, contact.displayName);
        },
        // up to 500 customers are checked one by one
        { timeout: 20_000 },
      );
    } catch (error) {
      logger.warn({
        event: 'outbound_preview.customer_unavailable',
        correlationId,
        ...errorSummary(error),
      });
      return new Map();
    }
    return visible;
  }
}

@Controller('api/v1/outbound/preview-campaigns')
export class OutboundPreviewCampaignsController extends PreviewHttp {
  constructor(
    @Inject(OUTBOUND_PREVIEW) preview: PreviewCampaigns,
    @Inject(OUTBOUND_PREVIEW_DATABASE) database: PrismaClient,
    @Optional() @Inject(OUTBOUND_PREVIEW_CUSTOMER_ACCESS) customerAccess?: CaseCustomerAccess,
  ) {
    super(preview, database, customerAccess);
  }

  @Get()
  @GatewayRoles('supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async list(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      items: await this.preview.listCampaigns(actor),
    }));
  }

  /** the teams and managed voice queues the form offers */
  @Get('options')
  @GatewayRoles('supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async options(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, (actor) => this.preview.options(actor));
  }

  @Post()
  @HttpCode(201)
  @GatewayRoles('supervisor', 'admin')
  async create(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) => this.preview.createCampaign(actor, body));
  }

  @Put(':campaignId')
  @GatewayRoles('supervisor', 'admin')
  async update(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('campaignId') campaignId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.preview.updateCampaign(actor, campaignId, body));
  }

  @Post(':campaignId/status')
  @HttpCode(200)
  @GatewayRoles('supervisor', 'admin')
  async status(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('campaignId') campaignId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.preview.setStatus(actor, campaignId, body));
  }

  @Post(':campaignId/contacts')
  @HttpCode(200)
  @GatewayRoles('supervisor', 'admin')
  async addContacts(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('campaignId') campaignId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.preview.addContacts(actor, campaignId, body));
  }

  @Get(':campaignId/records')
  @GatewayRoles('supervisor', 'admin')
  @Header('Cache-Control', 'no-store')
  async records(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('campaignId') campaignId: string,
    @Query('status') status: unknown,
  ) {
    return this.run(request, async (actor) => {
      if (status !== undefined && typeof status !== 'string')
        throw new PreviewError('INVALID_INPUT', 'status');
      const { campaign, records } = await this.preview.listRecords(actor, campaignId, status);
      const names = await this.visibleNames(
        actor.tenantId,
        campaign.ownerTeamId,
        records.map((item) => item.contactId),
        request.correlationId,
      );
      const items: ConsolePreviewRecord[] = records.map((item) => ({
        ...item,
        contactName: names.get(item.contactId) ?? null,
        customerVisible: names.has(item.contactId),
      }));
      return { items };
    });
  }
}

@Controller('api/v1/workspace/agent/preview')
export class AgentPreviewController extends PreviewHttp {
  constructor(
    @Inject(OUTBOUND_PREVIEW) preview: PreviewCampaigns,
    @Inject(OUTBOUND_PREVIEW_DATABASE) database: PrismaClient,
    @Inject(OUTBOUND_PREVIEW_GOVERNANCE) private readonly governance: CallbackGovernance,
    @Optional() @Inject(OUTBOUND_PREVIEW_CUSTOMER_ACCESS) customerAccess?: CaseCustomerAccess,
  ) {
    super(preview, database, customerAccess);
  }

  /** the record the Agent holds now (null when none) */
  @Get()
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async held(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      record: await this.shown(actor, await this.preview.held(actor), request.correlationId),
    }));
  }

  /** takes the next record (or returns the one held); null when nothing is due in an open window */
  @Post('next')
  @HttpCode(200)
  @GatewayRoles('agent')
  async next(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => ({
      record: await this.shown(actor, await this.preview.next(actor), request.correlationId),
    }));
  }

  @Post('records/:recordId/release')
  @HttpCode(200)
  @GatewayRoles('agent')
  async release(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, async (actor) => ({
      record: await this.preview.release(actor, recordId, body),
    }));
  }

  @Post('records/:recordId/skip')
  @HttpCode(200)
  @GatewayRoles('agent')
  async skip(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, async (actor) => ({
      record: await this.preview.skip(actor, recordId, body),
    }));
  }

  /** calls now: Governance decides first; the answer says whether the call rings, is moved or is held back */
  @Post('records/:recordId/dial')
  @HttpCode(200)
  @GatewayRoles('agent')
  async dial(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) =>
      this.preview.dial(
        actor,
        recordId,
        body,
        previewGovernanceDecider(this.governance, actor.tenantId),
        previewSettle(this.governance, actor.tenantId),
      ),
    );
  }

  private async shown(
    actor: PreviewActor,
    held: HeldRecordView | null,
    correlationId?: string,
  ): Promise<AgentPreviewRecord | null> {
    if (!held) return null;
    const teamId = await this.ownerTeam(actor, held.campaign.id);
    const names = teamId
      ? await this.visibleNames(actor.tenantId, teamId, [held.contactId], correlationId)
      : new Map<string, string | null>();
    const customerVisible = names.has(held.contactId);
    return {
      ...held,
      contactName: customerVisible ? held.contactName : null,
      numbers: held.numbers.map((number) => ({
        ...number,
        value: customerVisible ? number.value : null,
      })),
      customerVisible,
    };
  }

  private async ownerTeam(actor: PreviewActor, campaignId: string): Promise<string | null> {
    try {
      return await withTenantDatabaseTransaction(this.database, actor.tenantId, async (tx) => {
        const row = await tx.obPreviewCampaign.findUnique({
          where: { id: campaignId },
          select: { ownerTeamId: true },
        });
        return row?.ownerTeamId ?? null;
      });
    } catch {
      return null;
    }
  }
}

/**
 * the background round: every active tenant, one tenant failing does not stop the others. Holds that ran out go
 * back, ended calls settle their Governance reservation, wrapped-up calls close or come back later
 */
export async function maintainOutboundPreview(
  database: PrismaClient,
  preview: PreviewCampaigns,
  governance: CallbackGovernance,
): Promise<void> {
  const tenants = await database.tenant.findMany({
    where: { lifecycleStatus: 'ACTIVE' },
    select: { id: true },
  });
  for (const { id } of tenants) {
    try {
      const settle = previewSettle(governance, id);
      const result = await preview.maintain(id, async (reservationId, placed) => {
        // an unsettled reservation expires on its own (releaseExpiredReservations)
        await settle(reservationId, placed).catch((error: unknown) =>
          logger.warn({
            event: 'outbound_preview.reservation_settle_failed',
            tenantId: id,
            ...errorSummary(error),
          }),
        );
      });
      if (result.changed)
        logger.log({ event: 'outbound_preview.maintained', tenantId: id, ...result });
    } catch (error) {
      logger.warn({
        event: 'outbound_preview.maintain_failed',
        tenantId: id,
        ...errorSummary(error),
      });
    }
  }
}

/**
 * the campaign's team may work with the customer in Customer 360 (WORK or VIEW, as cases and callbacks); a database
 * error is rethrown so the command fails closed
 */
export const previewCustomerAccess: PreviewCustomerAccess = (transaction, team, contactId) =>
  customer360Access(
    transaction,
    { tenantId: team.tenantId, userId: '', role: 'AGENT', teamId: team.teamId },
    contactId,
  );

/** the preview call runs on the managed voice runtime of apps/router; its refusals become Dialer errors */
export const createManagedPreviewCalls = (access: CaseCustomerAccess): PreviewCallPort => ({
  async start(transaction: Prisma.TransactionClient, input) {
    const visible = await agentSeesCustomer(
      transaction,
      access,
      { tenantId: input.tenantId, userId: input.agentId },
      input.contactId,
    );
    try {
      const started = await startManagedCallback(transaction, {
        tenantId: input.tenantId,
        queueId: input.queueId,
        agentId: input.agentId,
        contactId: input.contactId,
        destination: input.destination,
        hideDestination: !visible,
        source: {
          kind: 'OUTBOUND_PREVIEW',
          campaignId: input.campaignId,
          recordId: input.recordId,
        },
      });
      return { interactionId: started.interactionId };
    } catch (error) {
      if (!(error instanceof ManagedCallbackError)) throw error;
      throw new PreviewError(
        error.code === 'VOICE_NOT_READY'
          ? 'VOICE_NOT_READY'
          : error.code === 'INVALID_DESTINATION'
            ? 'NUMBER_NOT_DIALABLE'
            : 'AGENT_NOT_AVAILABLE',
      );
    }
  },
});
export const managedPreviewCalls = createManagedPreviewCalls(customer360Access);
