import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  ForbiddenException,
  Get,
  HttpCode,
  Put,
  UnprocessableEntityException,
  Headers,
  Header,
  HttpException,
  InternalServerErrorException,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  lockPhoneVoiceState,
  Prisma,
  PrismaClient,
  withTenantDatabaseTransaction,
} from '@d-contact/db';
import { syncAgentWebchatState } from '@d-contact/router';
import { AGENT_SIP_CREDENTIALS, type AgentSipCredentialService } from './agent-sip-credentials.js';
import { customer360Access, type CaseCustomerAccess } from './agent-cases-api.js';
import { readCallTransfers, readConsult } from './call-transfers-api.js';
import { openConsultOf } from './consulted-agent.js';
import { agentSeesCustomer } from './customer-visibility.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { EmbedOriginService } from './embed-origins.js';
import { voiceDeviceReady } from './voice-device-store.js';
import { flowDataOf } from './webchat-service.js';
import { isClickToCall, readDialOutcome } from './click-to-call-lifecycle.js';
import { saveAgentWrapup, readAgentWrapup, readAgentWrapupCommand } from './agent-wrapup-v1.js';
import {
  readAgentHistory,
  readAgentHistorySummary,
  readAgentHistoryTranscript,
} from './agent-history.js';
import {
  activeNotReadyReasons,
  isActiveNotReadyReason,
  parseAfterWork,
  parseAgentSelfState,
  recordPostWrapupState,
  stateChangedBy,
  systemNotReadyReason,
} from './agent-not-ready.js';
import { notReadyReasonRequired } from './agent-policy.js';

export const AGENT_WORKSPACE_DATABASE = Symbol('AGENT_WORKSPACE_DATABASE');
export const AGENT_WORKSPACE_CUSTOMER_AVAILABLE = Symbol('AGENT_WORKSPACE_CUSTOMER_AVAILABLE');
/** whether a team may see a customer; the Customer 360 rule unless given */
export const AGENT_WORKSPACE_CUSTOMER_ACCESS = Symbol('AGENT_WORKSPACE_CUSTOMER_ACCESS');
export const AGENT_WORKSPACE_WEBCHAT = Symbol('AGENT_WORKSPACE_WEBCHAT');
/** #1061: the deployment has agent callbacks on */
export const AGENT_WORKSPACE_CALLBACKS = Symbol('AGENT_WORKSPACE_CALLBACKS');
/** #1073 the deployment has WFM scheduling on: agents read their own published shifts */
export const AGENT_WORKSPACE_MY_SHIFTS = Symbol('AGENT_WORKSPACE_MY_SHIFTS');
/** #1086: the deployment has outbound preview dialing on */
export const AGENT_WORKSPACE_OUTBOUND_PREVIEW = Symbol('AGENT_WORKSPACE_OUTBOUND_PREVIEW');
/** #1267: the deployment lets Agents transfer calls */
export const AGENT_WORKSPACE_CALL_TRANSFER = Symbol('AGENT_WORKSPACE_CALL_TRANSFER');
/** #1067: the deployment emits `interaction.outcome_recorded` when a disposition is recorded */
export const AGENT_WORKSPACE_OUTCOME_EVENTS = Symbol('AGENT_WORKSPACE_OUTCOME_EVENTS');
/** #AM3: the deployment has tenant dispositions on — the outcome event may then carry `dispositionCode` */
export const AGENT_WORKSPACE_DISPOSITIONS = Symbol('AGENT_WORKSPACE_DISPOSITIONS');

const logger = new Logger('AgentWorkspace');

async function wrapupOperation<Result>(
  request: AuthenticatedGatewayRequest,
  operation: () => Promise<Result>,
) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse();
      throw new HttpException(
        {
          ...(typeof body === 'object' ? body : { code: 'WRAPUP_REQUEST_FAILED' }),
          correlationId: request.correlationId,
        },
        error.getStatus(),
      );
    }
    throw new InternalServerErrorException({
      code: 'WRAPUP_REQUEST_FAILED',
      correlationId: request.correlationId,
    });
  }
}

function identity(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return request.gatewayIdentity;
}

function callerFrom(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  // #1061 a callback and #1086 a preview call show the number being called
  const caller =
    record.source === 'AGENT_CALLBACK' || record.source === 'OUTBOUND_PREVIEW'
      ? record.destination
      : record.caller;
  // Telephony's word for a caller who withheld the number
  return typeof caller === 'string' && caller !== 'anonymous' ? caller : null;
}

/** the number the Agent dialled themselves, so showing it discloses nothing */
async function clickToCallNumber(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  /** `externalId` of the interaction: the indexed key of its originate, read on every snapshot */
  originationUuid: string | null,
): Promise<string | null> {
  if (!originationUuid) return null;
  const originate = await transaction.dlVoiceOriginate.findFirst({
    where: { tenantId, originationUuid },
    select: { targetIdentityId: true },
  });
  if (!originate) return null;
  const identity = await transaction.contactIdentity.findFirst({
    where: { tenantId, id: originate.targetIdentityId, type: 'PHONE' },
    select: { value: true },
  });
  return identity?.value ?? null;
}

/** the customer whose number `callerFrom` shows on a call the system made; undefined = a number the caller showed us */
function dialedContact(metadata: unknown, linkedContactId: string | null) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const record = metadata as Record<string, unknown>;
  if (record.source !== 'AGENT_CALLBACK' && record.source !== 'OUTBOUND_PREVIEW') return undefined;
  // calls placed before this field was recorded
  return typeof record.destinationContactId === 'string'
    ? record.destinationContactId
    : linkedContactId;
}

function isCallback(metadata: unknown): boolean {
  return (
    Boolean(metadata) &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).source === 'AGENT_CALLBACK'
  );
}

function requiredUuid(value: string, field: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException(`${field} must be a UUID`);
  }
  return value;
}

function wrapupBody(value: { disposition?: unknown; commandId?: unknown; note?: unknown }) {
  if (Object.hasOwn(value, 'note')) {
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'note' });
  }
  if (typeof value.disposition !== 'string' || !/^[A-Z][A-Z0-9_]{1,79}$/.test(value.disposition)) {
    throw new BadRequestException('disposition must be an uppercase code');
  }
  if (typeof value.commandId !== 'string')
    throw new BadRequestException('commandId must be a UUID');
  return { disposition: value.disposition, commandId: requiredUuid(value.commandId, 'commandId') };
}

/**
 * AM2.4: present while the Agent may pause the recording of this call. `paused` is what the Agent asked for,
 * `confirmed` whether telephony has done it.
 */
function recordingControl(interaction: {
  state: string;
  queue: { recordingEnabled: boolean; recordingPauseResumeEnabled: boolean } | null;
  recordings: { pauseIntervals: Prisma.JsonValue; captureState: string; captureRequest: number }[];
}) {
  const { queue } = interaction;
  if (
    interaction.state !== 'ACTIVE' ||
    !queue?.recordingEnabled ||
    !queue.recordingPauseResumeEnabled
  )
    return {};
  const [recording] = interaction.recordings;
  const intervals = Array.isArray(recording?.pauseIntervals) ? recording.pauseIntervals : [];
  const last = intervals.at(-1) as { endedAt?: string } | undefined;
  const paused = !!last && !last.endedAt;
  return {
    recording: {
      paused,
      ...(recording ? { request: recording.captureRequest } : { started: false }),
      confirmed: !!recording && recording.captureState === (paused ? 'PAUSED' : 'RECORDING'),
    },
  };
}

@Controller('api/v1/workspace/agent')
export class AgentWorkspaceController {
  constructor(
    @Inject(AGENT_WORKSPACE_DATABASE) private readonly database: PrismaClient,
    @Inject(AGENT_SIP_CREDENTIALS)
    private readonly sipCredentialsService: AgentSipCredentialService,
    @Optional()
    @Inject(AGENT_WORKSPACE_CUSTOMER_AVAILABLE)
    private readonly customerAvailable = false,
    @Optional()
    @Inject(AGENT_WORKSPACE_WEBCHAT)
    private readonly chatChannels: readonly string[] = [],
    @Optional()
    @Inject(AGENT_WORKSPACE_CALLBACKS)
    private readonly callbacksAvailable = false,
    @Optional()
    @Inject(AGENT_WORKSPACE_OUTCOME_EVENTS)
    private readonly outcomeEvents = false,
    @Optional()
    @Inject(AGENT_WORKSPACE_DISPOSITIONS)
    private readonly dispositionsEnabled = false,
    @Optional()
    @Inject(AGENT_WORKSPACE_MY_SHIFTS)
    private readonly myShiftsAvailable = false,
    @Optional()
    @Inject(AGENT_WORKSPACE_OUTBOUND_PREVIEW)
    private readonly outboundPreviewAvailable = false,
    @Optional()
    @Inject(AGENT_WORKSPACE_CUSTOMER_ACCESS)
    private readonly customerAccess: CaseCustomerAccess = customer360Access,
    @Optional()
    @Inject(AGENT_WORKSPACE_CALL_TRANSFER)
    private readonly callTransferAvailable = false,
  ) {}

  @Get('history')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async history(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('limit') limit: unknown,
    @Query('cursor') cursor: unknown,
    @Query('from') from: unknown,
    @Query('to') to: unknown,
    @Query('disposition') disposition: unknown,
    @Query('channel') channel: unknown,
  ) {
    return wrapupOperation(request, () =>
      readAgentHistory(this.database, identity(request), {
        limit,
        cursor,
        from,
        to,
        disposition,
        channel,
      }),
    );
  }

  /** #1044 the messages of one of the Agent's own finished chats */
  @Get('history/:interactionId/transcript')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async historyTranscript(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    return wrapupOperation(request, () =>
      readAgentHistoryTranscript(this.database, identity(request), interactionId),
    );
  }

  @Get('history/summary')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async historySummary(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('period') period: unknown,
    @Query('channel') channel: unknown,
  ) {
    return wrapupOperation(request, async () => ({
      ...(await readAgentHistorySummary(
        this.database,
        identity(request),
        period,
        undefined,
        channel,
      )),
      // #1044 which channels this deployment has; the page shows channel filters only when there are two
      channels: ['VOICE', ...this.chatChannels],
    }));
  }

  @Get('snapshot')
  @GatewayRoles('agent')
  async snapshot(@Req() request: AuthenticatedGatewayRequest) {
    const actor = identity(request);
    let dialed: string | null | undefined;
    const snapshot = await withTenantDatabaseTransaction(
      this.database,
      actor.tenantId,
      async (transaction) => {
        const agent = await transaction.user.findFirst({
          where: {
            id: actor.userId,
            tenantId: actor.tenantId,
            role: 'AGENT',
            isActive: true,
          },
          select: {
            id: true,
            displayName: true,
            extension: true,
            stateLogs: {
              select: {
                state: true,
                startedAt: true,
                reasonCode: true,
                reason: true,
                actorUserId: true,
              },
              orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
              take: 1,
            },
          },
        });
        if (!agent) throw new NotFoundException();
        const latestState = agent.stateLogs[0];
        const changedBy = stateChangedBy(latestState, actor.userId);
        const systemReason = systemNotReadyReason(latestState);
        const supervisor =
          changedBy === 'SUPERVISOR' && latestState?.actorUserId
            ? await transaction.user.findFirst({
                where: { id: latestState.actorUserId, tenantId: actor.tenantId },
                select: { displayName: true },
              })
            : null;
        const afterWork = await transaction.agentAfterWorkState.findUnique({
          where: { tenantId_userId: { tenantId: actor.tenantId, userId: actor.userId } },
          select: { reasonCode: true },
        });

        const interaction = await transaction.interaction.findFirst({
          where: {
            tenantId: actor.tenantId,
            agentId: actor.userId,
            // #1044 chats are listed by the web chat API; this is the single call in hand
            channel: 'VOICE',
            state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] },
          },
          select: {
            id: true,
            state: true,
            direction: true,
            voiceWrapupPolicy: true,
            contactId: true,
            metadata: true,
            externalId: true,
            offerExpiresAt: true,
            answeredAt: true,
            endedAt: true,
            queue: {
              select: {
                id: true,
                name: true,
                recordingEnabled: true,
                recordingPauseResumeEnabled: true,
              },
            },
            recordings: {
              where: { deletedAt: null },
              take: 1,
              select: { pauseIntervals: true, captureState: true, captureRequest: true },
            },
            events: { select: { id: true }, orderBy: { id: 'desc' }, take: 1 },
          },
          orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
        });

        if (interaction) dialed = dialedContact(interaction.metadata, interaction.contactId);
        const flowData = flowDataOf(interaction?.metadata);
        // #1359 click-to-call keeps no number on the interaction: it is read from the identity that was dialled
        const clickToCall = isClickToCall(interaction?.metadata);
        const dialledNumber =
          interaction && clickToCall
            ? await clickToCallNumber(transaction, actor.tenantId, interaction.externalId)
            : null;
        // a transferred call can still be in hand after the deployment was switched off: say where it came from
        const transfers =
          interaction &&
          (await readCallTransfers(transaction, actor.tenantId, actor.userId, interaction));
        const consult = interaction
          ? null
          : await readConsult(transaction, actor.tenantId, actor.userId);
        return {
          capabilities: {
            voiceWrapupV1: 1,
            // #938 the server supports Not Ready + reason, Offline and the after-work state (#937) — the Workspace opens the state picker
            agentStatusV1: 1,
            ...(this.customerAvailable ? { workCustomerV1: 1 } : {}),
            // #1044 the deployment has web chat on — the Workspace lists and answers chats
            ...(this.chatChannels.length ? { webchatV1: 1 } : {}),
            // #1061 the deployment has agent callbacks on — the Workspace schedules and dials them
            ...(this.callbacksAvailable ? { agentCallbacksV1: 1 } : {}),
            // #1073 the deployment has WFM scheduling on — the Workspace shows the Agent's own shifts
            ...(this.myShiftsAvailable ? { wfmMyShiftsV1: 1 } : {}),
            // #1086 the deployment has preview dialing on — the Workspace takes and calls campaign records
            ...(this.outboundPreviewAvailable ? { outboundPreviewV1: 1 } : {}),
            // #1267 the deployment has call transfer on — the Workspace shows the button
            ...(this.callTransferAvailable ? { callTransferV1: 1 } : {}),
          },
          agent: {
            id: agent.id,
            displayName: agent.displayName,
            extension: agent.extension,
            state: latestState?.state ?? 'OFFLINE',
            // #937 time in the state, the Not Ready reason and who changed it (Supervisor forced = the name and reason entered)
            stateSince: latestState?.startedAt.toISOString() ?? null,
            reasonCode: latestState?.reasonCode ?? null,
            changedBy,
            ...(systemReason ? { systemReason } : {}),
            ...(changedBy === 'SUPERVISOR'
              ? {
                  changedByName: supervisor?.displayName ?? null,
                  changeNote: latestState?.reason ?? null,
                }
              : {}),
            afterWork: afterWork
              ? {
                  state: 'BREAK' as const,
                  ...(afterWork.reasonCode ? { reasonCode: afterWork.reasonCode } : {}),
                }
              : { state: 'AVAILABLE' as const },
          },
          interaction: interaction
            ? {
                id: interaction.id,
                state: interaction.state,
                direction: interaction.direction,
                voiceWrapupPolicy: interaction.voiceWrapupPolicy,
                version: (interaction.events[0]?.id ?? 0n).toString(),
                caller: clickToCall ? dialledNumber : callerFrom(interaction.metadata),
                ...(clickToCall ? { clickToCall: true } : {}),
                callback: isCallback(interaction.metadata),
                queue: interaction.queue && {
                  id: interaction.queue.id,
                  name: interaction.queue.name,
                },
                offerExpiresAt: interaction.offerExpiresAt?.toISOString() ?? null,
                answeredAt: interaction.answeredAt?.toISOString() ?? null,
                endedAt: interaction.endedAt?.toISOString() ?? null,
                // #1248 what the voice flow gathered before the call reached the Agent
                ...(flowData.length ? { flowData } : {}),
                ...recordingControl(interaction),
                ...transfers,
              }
            : null,
          // #1267 a colleague calls before sending a customer on: not work of this Agent yet
          ...(consult ? { consult } : {}),
        };
      },
    );
    // the number of a customer the team may not see stays hidden, as in the list the call was made from
    if (snapshot.interaction && dialed !== undefined && !(await this.seesCustomer(actor, dialed)))
      return { ...snapshot, interaction: { ...snapshot.interaction, caller: null } };
    return snapshot;
  }

  /** its own transaction: failing to check hides the customer but never fails the snapshot */
  private async seesCustomer(
    actor: { tenantId: string; userId: string },
    contactId: string | null,
  ): Promise<boolean> {
    if (!contactId) return false;
    const agent = { tenantId: actor.tenantId, userId: actor.userId };
    try {
      return await withTenantDatabaseTransaction(this.database, actor.tenantId, (transaction) =>
        agentSeesCustomer(transaction, this.customerAccess, agent, contactId),
      );
    } catch (error) {
      logger.warn({
        event: 'agent_snapshot.customer_unavailable',
        name: error instanceof Error ? error.name : typeof error,
      });
      return false;
    }
  }

  @Post('availability')
  @HttpCode(200)
  @GatewayRoles('agent')
  async becomeAvailable(
    @Req() request: AuthenticatedGatewayRequest,
    @Headers('x-work-session-lease-id') workSessionLeaseId: string | undefined,
    @Body() body: unknown,
  ) {
    const actor = identity(request);
    const leaseId = requiredUuid(workSessionLeaseId ?? '', 'x-work-session-lease-id');
    // #937: AVAILABLE (original), BREAK + reasonCode (Not Ready) or OFFLINE of the Agent themselves
    const requested = parseAgentSelfState(body);
    if (!requested) throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'state' });
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      await transaction.$queryRaw(Prisma.sql`
        SELECT id FROM users WHERE tenant_id = ${actor.tenantId}::uuid
          AND id = ${actor.userId}::uuid FOR NO KEY UPDATE
      `);
      const agent = await transaction.user.findFirst({
        where: { id: actor.userId, tenantId: actor.tenantId, role: 'AGENT', isActive: true },
        select: { id: true },
      });
      if (!agent) throw new NotFoundException();
      await transaction.$queryRaw(Prisma.sql`
        SELECT id FROM agent_work_session_leases WHERE tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid AND id = ${leaseId}::uuid FOR UPDATE
      `);
      const lease = await transaction.agentWorkSessionLease.findFirst({
        where: {
          id: leaseId,
          tenantId: actor.tenantId,
          userId: actor.userId,
          releasedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { surface: true, hostOrigin: true, voiceDeviceId: true },
      });
      if (!lease) throw new ForbiddenException({ code: 'WORK_SESSION_CHANGED' });
      if (lease.surface === 'embedded') {
        await transaction.$queryRaw(Prisma.sql`
          SELECT id FROM tenant_embed_origins WHERE tenant_id = ${actor.tenantId}::uuid
            AND origin = ${lease.hostOrigin} FOR SHARE
        `);
        if (
          !lease.hostOrigin ||
          !(await new EmbedOriginService(this.database).isEmbeddableInTransaction(
            transaction,
            actor.tenantId,
            lease.hostOrigin,
          ))
        )
          throw new ForbiddenException({ code: 'EMBED_ORIGIN_NOT_ALLOWED' });
      }
      if (requested.state === 'AVAILABLE') {
        const credential = await transaction.agentSipCredential.findFirst({
          where: {
            workSessionLeaseId: leaseId,
            tenantId: actor.tenantId,
            userId: actor.userId,
            revokedAt: null,
          },
          select: { workSessionLeaseId: true },
        });
        if (!credential) throw new ConflictException({ code: 'AGENT_SIP_NOT_READY' });
        // #1100: with an external voice device, that device must be online, SIP registered and have a microphone
        if (
          lease.voiceDeviceId &&
          !(await voiceDeviceReady(transaction, actor.tenantId, lease.voiceDeviceId))
        )
          throw new ConflictException({ code: 'VOICE_DEVICE_NOT_READY' });
      }
      const busy = await transaction.interaction.groupBy({
        by: ['channel'],
        where: {
          tenantId: actor.tenantId,
          agentId: actor.userId,
          channel: { in: ['VOICE', 'WEBCHAT', 'LINE'] },
          state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] },
        },
        _count: true,
      });
      const chatsInHand = busy.some((row) => row.channel === 'WEBCHAT' || row.channel === 'LINE');
      // #1044 an Agent who signed in again while still holding chats continues them: the state follows the chats
      if (
        chatsInHand &&
        requested.state === 'AVAILABLE' &&
        !busy.some((row) => row.channel === 'VOICE')
      ) {
        await syncAgentWebchatState(transaction, actor.tenantId, actor.userId, { resume: true });
        const resumed = await transaction.agentStateLog.findFirst({
          where: { tenantId: actor.tenantId, userId: actor.userId },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          select: { state: true },
        });
        if (resumed && ['RESERVED', 'BUSY', 'ACW'].includes(resumed.state))
          return { state: resumed.state };
      }
      // cannot change on their own during work — use the after-work state (PUT after-work) instead
      if (busy.length || (await openConsultOf(transaction, actor.tenantId, actor.userId)))
        throw new ConflictException({ code: 'WORK_SESSION_BUSY' });
      // #1112 Phone: customer work and a Phone call never share the voice; end the Phone call first. The same
      // per-user lock Phone takes, so a Phone call cannot start in between
      if (
        requested.state === 'AVAILABLE' &&
        (await lockPhoneVoiceState(transaction, actor.tenantId, actor.userId)).phoneCallLive
      )
        throw new ConflictException({ code: 'PHONE_CALL_ACTIVE' });
      if (
        requested.reasonCode &&
        !(await isActiveNotReadyReason(transaction, actor.tenantId, requested.reasonCode))
      )
        throw new UnprocessableEntityException({ code: 'NOT_READY_REASON_INACTIVE' });
      if (
        requested.state === 'BREAK' &&
        !requested.reasonCode &&
        (await notReadyReasonRequired(transaction, actor.tenantId))
      )
        throw new UnprocessableEntityException({ code: 'NOT_READY_REASON_REQUIRED' });
      const latest = await transaction.agentStateLog.findFirst({
        where: { tenantId: actor.tenantId, userId: actor.userId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        select: { state: true, reasonCode: true, actorUserId: true },
      });
      const reasonCode = requested.reasonCode ?? null;
      // only the Agent's own same state is a repeat: a Not Ready without a reason that the system or a
      // Supervisor set (a router cooldown ends by itself) becomes the Agent's own (#1329)
      if (
        latest?.state !== requested.state ||
        (latest?.reasonCode ?? null) !== reasonCode ||
        latest?.actorUserId !== actor.userId
      )
        await transaction.agentStateLog.create({
          data: {
            tenantId: actor.tenantId,
            userId: actor.userId,
            state: requested.state,
            reasonCode,
            actorUserId: actor.userId,
            reason: {
              AVAILABLE: 'agent_self_available',
              BREAK: 'agent_self_not_ready',
              OFFLINE: 'agent_self_offline',
            }[requested.state],
          },
        });
      return { state: requested.state, ...(reasonCode ? { reasonCode } : {}) };
    });
  }

  /** #937 the Not Ready reasons the Agent can choose now, in the order the Admin set (#936) */
  @Get('not-ready-reasons')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async notReadyReasons(@Req() request: AuthenticatedGatewayRequest) {
    const actor = identity(request);
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => ({
      reasons: await activeNotReadyReasons(transaction, actor.tenantId),
      // #1329 false = the Agent may also go Not Ready without one
      reasonRequired: await notReadyReasonRequired(transaction, actor.tenantId),
    }));
  }

  /**
   * #937 the after-work state — used when closing work after a call (wrap-up) once; unset = Ready
   * can be set at any time; this value lives on the server so it is not lost on reload
   */
  @Put('after-work')
  @HttpCode(200)
  @GatewayRoles('agent')
  async afterWork(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    const actor = identity(request);
    const requested = parseAfterWork(body);
    if (!requested) throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'state' });
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      const agent = await transaction.user.findFirst({
        where: { id: actor.userId, tenantId: actor.tenantId, role: 'AGENT', isActive: true },
        select: { id: true },
      });
      if (!agent) throw new NotFoundException();
      const key = { tenantId_userId: { tenantId: actor.tenantId, userId: actor.userId } };
      if (requested.state === 'AVAILABLE') {
        await transaction.agentAfterWorkState.deleteMany({
          where: { tenantId: actor.tenantId, userId: actor.userId },
        });
        return { afterWork: { state: 'AVAILABLE' as const } };
      }
      const reasonCode = requested.reasonCode ?? null;
      if (reasonCode && !(await isActiveNotReadyReason(transaction, actor.tenantId, reasonCode)))
        throw new UnprocessableEntityException({ code: 'NOT_READY_REASON_INACTIVE' });
      if (!reasonCode && (await notReadyReasonRequired(transaction, actor.tenantId)))
        throw new UnprocessableEntityException({ code: 'NOT_READY_REASON_REQUIRED' });
      await transaction.agentAfterWorkState.upsert({
        where: key,
        create: { tenantId: actor.tenantId, userId: actor.userId, state: 'BREAK', reasonCode },
        update: { reasonCode, updatedAt: new Date() },
      });
      return {
        afterWork: { state: 'BREAK' as const, ...(reasonCode ? { reasonCode } : {}) },
      };
    });
  }

  @Post('interactions/:interactionId/wrapup')
  @GatewayRoles('agent')
  async submitWrapup(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body() body: { disposition?: unknown; commandId?: unknown },
  ) {
    const actor = identity(request);
    const input = wrapupBody(body);
    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      const resourceId = requiredUuid(interactionId, 'interactionId');
      const receipt = await transaction.commandReceipt.findUnique({
        where: { tenantId_commandId: { tenantId: actor.tenantId, commandId: input.commandId } },
        select: { actorUserId: true, action: true, resourceId: true, result: true },
      });
      if (receipt) {
        if (
          receipt.actorUserId !== actor.userId ||
          receipt.action !== 'AGENT_WRAPUP_SUBMIT' ||
          receipt.resourceId !== resourceId
        ) {
          throw new BadRequestException('commandId was already used for another command');
        }
        return receipt.result;
      }
      const interaction = await transaction.interaction.findFirst({
        where: { id: resourceId, tenantId: actor.tenantId, agentId: actor.userId, state: 'WRAPUP' },
        select: { id: true, voiceWrapupPolicy: true },
      });
      if (!interaction) throw new NotFoundException();
      if (interaction.voiceWrapupPolicy === 'VOICE_NOTE_V1') {
        throw new ConflictException({ code: 'WRAPUP_V1_REQUIRED' });
      }
      await transaction.interaction.updateMany({
        where: {
          id: interaction.id,
          tenantId: actor.tenantId,
          agentId: actor.userId,
          state: 'WRAPUP',
        },
        data: { state: 'COMPLETED', wrapUpCode: input.disposition },
      });
      await transaction.interactionEvent.create({
        data: {
          tenantId: actor.tenantId,
          interactionId: interaction.id,
          type: 'interaction.wrapup_completed',
          payload: { disposition: input.disposition, commandId: input.commandId },
        },
      });
      await recordPostWrapupState(transaction, actor.tenantId, actor.userId, false, interaction.id);
      const result = {
        interactionId: interaction.id,
        state: 'COMPLETED',
        disposition: input.disposition,
      };
      await transaction.commandReceipt.create({
        data: {
          tenantId: actor.tenantId,
          commandId: input.commandId,
          actorUserId: actor.userId,
          action: 'AGENT_WRAPUP_SUBMIT',
          resourceId: interaction.id,
          result,
        },
      });
      return result;
    });
  }

  @Post('interactions/:interactionId/wrapup-v1')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @GatewayRoles('agent')
  async submitWrapupV1(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body() body: unknown,
  ) {
    return wrapupOperation(request, () =>
      saveAgentWrapup(this.database, identity(request), interactionId, body, {
        emitOutcome: this.outcomeEvents,
        dispositionCodes: this.dispositionsEnabled,
      }),
    );
  }

  @Get('interactions/:interactionId/wrapup-result')
  @Header('Cache-Control', 'no-store')
  @GatewayRoles('agent')
  async wrapupResult(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    return wrapupOperation(request, () =>
      readAgentWrapup(this.database, identity(request), interactionId),
    );
  }

  /** #1359 why the customer of a call the Agent dialled was never connected */
  @Get('interactions/:interactionId/dial-outcome')
  @Header('Cache-Control', 'no-store')
  @GatewayRoles('agent')
  async dialOutcome(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    const found = await readDialOutcome(
      this.database,
      identity(request),
      requiredUuid(interactionId, 'interactionId'),
    );
    if (!found) throw new NotFoundException({ code: 'NOT_FOUND' });
    return found;
  }

  @Get('interactions/:interactionId/wrapup-commands/:commandId')
  @Header('Cache-Control', 'no-store')
  @GatewayRoles('agent')
  async wrapupCommand(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Param('commandId') commandId: string,
  ) {
    return wrapupOperation(request, () =>
      readAgentWrapupCommand(this.database, identity(request), interactionId, commandId),
    );
  }

  @Get('sip-credentials')
  @GatewayRoles('agent')
  async sipCredentials(
    @Req() request: AuthenticatedGatewayRequest,
    @Headers('x-work-session-lease-id') workSessionLeaseId: string | undefined,
  ) {
    const actor = identity(request);
    const leaseId = requiredUuid(workSessionLeaseId ?? '', 'x-work-session-lease-id');
    // #1100: while a voice device is attached it holds the audio and gets the credential through the Device Hub
    return this.sipCredentialsService.issue({
      tenantId: actor.tenantId,
      userId: actor.userId,
      workSessionLeaseId: leaseId,
      voiceDeviceId: null,
    });
  }
}
