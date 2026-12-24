/**
 * #1061 — the HTTP of agent-scheduled callbacks (`/api/v1/workspace/agent/callbacks`)
 *
 * All `ob_callbacks` writes go through `AgentCallbacks` of `@d-contact/dialer`; this file turns HTTP into commands
 * and maps errors to a status. The customer's name and number are shown only while the viewer's team still has
 * WORK or VIEW permission on that customer in Customer 360 (the same rule as cases); dialing never needs them.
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
  Query,
  Req,
  StreamableFile,
} from '@nestjs/common';
import { type Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  AgentCallbackError,
  AgentCallbacks,
  type AgentCallbackActor,
  type AgentCallbackOptions,
  type AgentCallbackView,
  type AgentCallbackDecider,
  type CallbackCallPort,
} from '@d-contact/dialer';
import type {
  AuthorizationOutcome,
  AuthorizeAndReserveInput,
  ReservationCommand,
} from '@d-contact/cxa-contracts';
import { ManagedCallbackError, startManagedCallback } from '@d-contact/router';
import { customer360Access, type CaseCustomerAccess } from './agent-cases-api.js';
import { agentSeesCustomer } from './customer-visibility.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const AGENT_CALLBACKS = Symbol('AGENT_CALLBACKS');
export const AGENT_CALLBACKS_DATABASE = Symbol('AGENT_CALLBACKS_DATABASE');
export const AGENT_CALLBACKS_CUSTOMER_ACCESS = Symbol('AGENT_CALLBACKS_CUSTOMER_ACCESS');
export const AGENT_CALLBACKS_GOVERNANCE = Symbol('AGENT_CALLBACKS_GOVERNANCE');
export const AGENT_CALLBACKS_VOICEMAILS = Symbol('AGENT_CALLBACKS_VOICEMAILS');

/** #1372 6c where the messages of voice flows are kept (the recordings bucket, under voicemails/) */
export interface VoicemailStorage {
  readVoicemail(input: { tenantId: string; storageKey: string }): Promise<Buffer>;
}
export const AGENT_CALLBACK_SOURCE = 'AGENT_CALLBACK';
export const AGENT_CALLBACK_PURPOSE = 'SERVICE';

export interface CallbackGovernance {
  authorizeAndReserve(
    tenantId: string,
    input: AuthorizeAndReserveInput,
  ): Promise<AuthorizationOutcome>;
  changeReservationState(
    tenantId: string,
    reservationId: string,
    command: ReservationCommand,
  ): Promise<unknown>;
}

/**
 * Contact Governance for a callback (purpose SERVICE, channel VOICE), asked here because Dialer does not hold the
 * Governance port (CG4-REG02). When scheduling, the reservation is only a check and is given back at once; when
 * dialing it is confirmed once the call is placed and given back when nothing was placed
 */
export function governanceDecider(
  governance: CallbackGovernance,
  tenantId: string,
): AgentCallbackDecider {
  return async (request) => {
    const outcome = await governance.authorizeAndReserve(tenantId, {
      channel: 'VOICE',
      purpose: AGENT_CALLBACK_PURPOSE,
      source: AGENT_CALLBACK_SOURCE,
      sourceId: request.callbackId ?? request.interactionId ?? request.commandId,
      // a fresh key per attempt: a command that failed after ALLOW (no receipt) and is sent again must be decided
      // again, not answered with the earlier ALLOW (a committed command never gets here: its receipt answers it)
      actionKey: `agent-callback-${request.stage === 'SCHEDULE' ? 'schedule' : 'dial'}:${request.commandId}:${randomUUID()}`,
      policyVersion: 1,
      contactId: request.contactId,
      identityId: request.identityId,
    });
    const decision = {
      decision: outcome.decision,
      decisionId: outcome.decisionId,
      reasonCode: outcome.reasonCode,
      ...(outcome.nextEligibleAt ? { nextEligibleAt: outcome.nextEligibleAt } : {}),
    };
    const reservationId = outcome.reservationId;
    if (request.stage === 'SCHEDULE') {
      if (reservationId)
        await governance.changeReservationState(tenantId, reservationId, 'RELEASE');
      return decision;
    }
    let settled = false;
    return {
      ...decision,
      ...(reservationId ? { reservationId } : {}),
      settle: async (placed) => {
        if (settled || !reservationId) return;
        settled = true;
        await governance.changeReservationState(
          tenantId,
          reservationId,
          placed ? 'CONFIRM' : 'RELEASE',
        );
      },
    };
  };
}
const logger = new Logger('AgentCallbacks');

function errorSummary(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  return { name: error instanceof Error ? error.name : typeof error, ...(code ? { code } : {}) };
}

function actorOf(request: AuthenticatedGatewayRequest): AgentCallbackActor {
  const identity = request.gatewayIdentity;
  if (!identity) throw new ForbiddenException();
  return { tenantId: identity.tenantId, userId: identity.userId };
}

function record(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new AgentCallbackError('INVALID_INPUT', 'body');
  return body as Record<string, unknown>;
}

/** maps a Dialer error to HTTP with a code and correlationId so the client can decide */
export function callbackHttpError(error: unknown, correlationId?: string): HttpException {
  if (error instanceof HttpException) return error;
  if (error instanceof AgentCallbackError) {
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
  logger.error({ event: 'callback_request_failed', correlationId, ...errorSummary(error) });
  return new InternalServerErrorException({
    code: 'CALLBACK_REQUEST_FAILED',
    ...(correlationId ? { correlationId } : {}),
  });
}

/** what the schedule dialog gets; a number the team may not see keeps its id, so it can still be called back */
export type AgentCallbackShownOptions = Omit<AgentCallbackOptions, 'numbers'> & {
  numbers: (Omit<AgentCallbackOptions['numbers'][number], 'value'> & { value: string | null })[];
  customerVisible: boolean;
};

/** the same line in national and international form (0812345678, +66812345678) */
function sameLine(left: string, right: string): boolean {
  const a = left.replace(/\D/g, '');
  const b = right.replace(/\D/g, '');
  if (!a || !b) return false;
  return a === b || a.replace(/^0/, '66') === b || a === b.replace(/^0/, '66');
}

export type AgentCallbackListItem = Omit<AgentCallbackView, 'contactName' | 'number'> & {
  /** null when the team may no longer see this customer */
  contactName: string | null;
  number: string | null;
  customerVisible: boolean;
};

@Controller('api/v1/workspace/agent/callbacks')
export class AgentCallbacksController {
  private readonly customerAccess: CaseCustomerAccess;

  constructor(
    @Inject(AGENT_CALLBACKS) private readonly callbacks: AgentCallbacks,
    @Inject(AGENT_CALLBACKS_DATABASE) private readonly database: PrismaClient,
    @Inject(AGENT_CALLBACKS_GOVERNANCE) private readonly governance: CallbackGovernance,
    @Optional() @Inject(AGENT_CALLBACKS_CUSTOMER_ACCESS) customerAccess?: CaseCustomerAccess,
    @Optional() @Inject(AGENT_CALLBACKS_VOICEMAILS) private readonly voicemails?: VoicemailStorage,
  ) {
    this.customerAccess = customerAccess ?? customer360Access;
  }

  @Get()
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async list(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (actor) => {
      const page = await this.callbacks.list(actor);
      const visible = await this.visibleCustomers(
        actor,
        page.items.map((item) => item.contactId),
        request.correlationId,
      );
      const items: AgentCallbackListItem[] = page.items.map((item) => {
        const customerVisible = visible.has(item.contactId);
        return {
          ...item,
          contactName: customerVisible ? item.contactName : null,
          number: customerVisible ? item.number : null,
          customerVisible,
        };
      });
      return { items, serverTime: page.serverTime };
    });
  }

  /**
   * #1372 6c plays a message the caller left with the callback. Like the name and number, only while the team may
   * still see the customer: the message is the customer's own voice
   */
  @Get(':id/voicemails/:voicemailId')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async voicemail(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Param('voicemailId') voicemailId: string,
  ): Promise<StreamableFile> {
    return this.run(request, async (actor) => {
      const storage = this.voicemails;
      if (!storage) throw new AgentCallbackError('VOICEMAIL_NOT_READY');
      const message = await this.callbacks.voicemail(actor, id, voicemailId);
      const visible = await this.visibleCustomers(
        actor,
        [message.contactId],
        request.correlationId,
      );
      if (!visible.has(message.contactId)) throw new AgentCallbackError('VOICEMAIL_NOT_FOUND');
      const bytes = await storage.readVoicemail({
        tenantId: actor.tenantId,
        storageKey: message.storageKey,
      });
      // recorded only once the team could see the customer and the file was read
      await this.callbacks.voicemailPlayed(actor, id, voicemailId);
      return new StreamableFile(bytes, {
        type: 'audio/wav',
        disposition: 'inline',
        length: bytes.byteLength,
      });
    });
  }

  /** what the schedule dialog shows for the work the Agent holds */
  @Get('options')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async options(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('interactionId') interactionId: unknown,
  ): Promise<AgentCallbackShownOptions> {
    return this.run(request, async (actor) => {
      const options = await this.callbacks.options(actor, interactionId);
      const visible = await this.visibleCustomers(
        actor,
        [options.contactId],
        request.correlationId,
      );
      const customerVisible = visible.has(options.contactId);
      // the number that called in is on the Agent's screen already; hiding it here could pick the wrong one
      const caller = customerVisible
        ? null
        : await this.inboundCaller(actor, options.interactionId);
      return {
        ...options,
        contactName: customerVisible ? options.contactName : null,
        numbers: options.numbers.map((number) => ({
          ...number,
          value:
            customerVisible || (caller !== null && sameLine(caller, number.value))
              ? number.value
              : null,
        })),
        customerVisible,
      };
    });
  }

  @Post()
  @HttpCode(201)
  @GatewayRoles('agent')
  async schedule(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return this.run(request, (actor) =>
      this.callbacks.schedule(
        actor,
        record(body),
        governanceDecider(this.governance, actor.tenantId),
      ),
    );
  }

  @Post(':callbackId/reschedule')
  @HttpCode(200)
  @GatewayRoles('agent')
  async reschedule(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('callbackId') callbackId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.callbacks.reschedule(actor, callbackId, record(body)));
  }

  @Post(':callbackId/cancel')
  @HttpCode(200)
  @GatewayRoles('agent')
  async cancel(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('callbackId') callbackId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) => this.callbacks.cancel(actor, callbackId, record(body)));
  }

  /** dial now: Governance decides first; the answer says whether the call is ringing, moved, cancelled or held */
  @Post(':callbackId/dial')
  @HttpCode(200)
  @GatewayRoles('agent')
  async dial(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('callbackId') callbackId: string,
    @Body() body: unknown,
  ) {
    return this.run(request, (actor) =>
      this.callbacks.dial(
        actor,
        callbackId,
        record(body),
        governanceDecider(this.governance, actor.tenantId),
      ),
    );
  }

  private async run<T>(
    request: AuthenticatedGatewayRequest,
    work: (actor: AgentCallbackActor) => Promise<T>,
  ): Promise<T> {
    try {
      return await work(actorOf(request));
    } catch (error) {
      throw callbackHttpError(error, request.correlationId);
    }
  }

  /** the number of the customer who called the Agent; null for chats and calls the system made */
  private inboundCaller(actor: AgentCallbackActor, interactionId: string): Promise<string | null> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      const work = await transaction.interaction.findFirst({
        where: {
          tenantId: actor.tenantId,
          id: interactionId,
          agentId: actor.userId,
          channel: 'VOICE',
          direction: 'INBOUND',
        },
        select: { metadata: true },
      });
      const caller = (work?.metadata as { caller?: unknown } | null | undefined)?.caller;
      return typeof caller === 'string' && caller !== 'anonymous' ? caller : null;
    });
  }

  /** customers the viewer's team may see now; failing to check hides them all (fail closed) */
  private async visibleCustomers(
    actor: AgentCallbackActor,
    contactIds: string[],
    correlationId?: string,
  ): Promise<Set<string>> {
    const visible = new Set<string>();
    const unique = [...new Set(contactIds)];
    if (unique.length === 0) return visible;
    try {
      await withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
        const user = await transaction.user.findFirst({
          where: { tenantId: actor.tenantId, id: actor.userId, role: 'AGENT', isActive: true },
          select: { teamId: true },
        });
        if (!user?.teamId) return;
        const workActor = {
          tenantId: actor.tenantId,
          userId: actor.userId,
          role: 'AGENT' as const,
          teamId: user.teamId,
        };
        for (const contactId of unique)
          if (await this.customerAccess(transaction, workActor, contactId)) visible.add(contactId);
      });
    } catch (error) {
      logger.warn({
        event: 'callback_customer_unavailable',
        correlationId,
        ...errorSummary(error),
      });
      return new Set();
    }
    return visible;
  }
}

/**
 * the background round: every active tenant, one tenant failing does not stop the others. Settled dial attempts
 * confirm their Governance reservation when the Agent answered and release it when nothing reached the customer
 */
export async function maintainAgentCallbacks(
  database: PrismaClient,
  callbacks: AgentCallbacks,
  governance: CallbackGovernance,
): Promise<void> {
  const tenants = await database.tenant.findMany({
    where: { lifecycleStatus: 'ACTIVE' },
    select: { id: true },
  });
  for (const { id } of tenants) {
    try {
      const { reservations, ...result } = await callbacks.maintain(id);
      for (const { reservationId, placed } of reservations)
        await governance
          .changeReservationState(id, reservationId, placed ? 'CONFIRM' : 'RELEASE')
          // an unsettled reservation expires on its own (releaseExpiredReservations)
          .catch((error: unknown) =>
            logger.warn({
              event: 'agent_callbacks.reservation_settle_failed',
              tenantId: id,
              ...errorSummary(error),
            }),
          );
      if (result.expired || result.escalated || result.connected || result.notConnected)
        logger.log({ event: 'agent_callbacks.maintained', tenantId: id, ...result });
    } catch (error) {
      logger.warn({
        event: 'agent_callbacks.maintain_failed',
        tenantId: id,
        ...errorSummary(error),
      });
    }
  }
}

/** the callback call runs on the managed voice runtime of apps/router; its refusals become Dialer errors */
export const createManagedCallbackCalls = (access: CaseCustomerAccess): CallbackCallPort => ({
  async start(transaction: Prisma.TransactionClient, input) {
    const visible = await agentSeesCustomer(
      transaction,
      access,
      { tenantId: input.tenantId, userId: input.agentId },
      input.contactId,
    );
    try {
      return await startManagedCallback(transaction, { ...input, hideDestination: !visible });
    } catch (error) {
      if (!(error instanceof ManagedCallbackError)) throw error;
      throw new AgentCallbackError(
        error.code === 'VOICE_NOT_READY'
          ? 'VOICE_NOT_READY'
          : error.code === 'INVALID_DESTINATION'
            ? 'NUMBER_NOT_DIALABLE'
            : 'AGENT_NOT_AVAILABLE',
      );
    }
  },
});
export const managedCallbackCalls = createManagedCallbackCalls(customer360Access);
