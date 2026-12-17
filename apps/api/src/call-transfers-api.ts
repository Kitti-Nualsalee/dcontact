/**
 * #1267 (ADR-043): an Agent sends the call in hand to another queue, or asks a colleague first (consult).
 *
 * The Router decides and Telephony acts; the API only writes the request. `REQUESTED` is not done yet: the Workspace
 * reads the outcome from its snapshot. The note is personal data: it goes to its writer and to the Agent who takes the
 * new work, never to a log or an event.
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
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Prisma, PrismaClient } from '@d-contact/db';
import { ManagedVoiceRuntime, type ManagedVoiceTransferAnswer } from '@d-contact/router';
import { openConsultOf } from './consulted-agent.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const CALL_TRANSFERS_DATABASE = Symbol('CALL_TRANSFERS_DATABASE');
export const TRANSFER_NOTE_MAX = 1000;

const SEARCH_MAX = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value))
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field });
  return value.toLowerCase();
}

function transferNote(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const note = typeof value === 'string' ? value.trim() : undefined;
  // counted in characters, as the database does; it cannot store NUL
  if (note === undefined || [...note].length > TRANSFER_NOTE_MAX || note.includes('\0'))
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'note' });
  return note || undefined;
}

const ACTIONS = { complete: 'COMPLETE', return: 'RETURN', leave: 'LEAVE' } as const;

@Controller('api/v1/workspace/agent')
export class CallTransfersController {
  private readonly runtime: ManagedVoiceRuntime;

  constructor(@Inject(CALL_TRANSFERS_DATABASE) database: PrismaClient) {
    this.runtime = new ManagedVoiceRuntime(
      database,
      { execute: () => Promise.reject(new Error('the API does not dispatch voice commands')) },
      database,
    );
  }

  @Get('interactions/:interactionId/transfer-targets')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async targets(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    const answer = await this.runtime.transferTargets({
      ...actorOf(request),
      interactionId: uuid(interactionId, 'interactionId'),
    });
    if ('refused' in answer) throw new ConflictException({ code: refusalCode(answer.refused) });
    return { queues: answer.queues.map(({ queueId, ...queue }) => ({ id: queueId, ...queue })) };
  }

  /** Colleagues by name, team and state only; those who are not FREE are listed but cannot be asked. */
  @Get('interactions/:interactionId/consult-targets')
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async consultTargets(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Query('search') search: unknown,
  ) {
    const wanted = search === undefined ? '' : search;
    if (typeof wanted !== 'string' || wanted.length > SEARCH_MAX || wanted.includes('\0'))
      throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'search' });
    const answer = await this.runtime.consultTargets({
      ...actorOf(request),
      interactionId: uuid(interactionId, 'interactionId'),
      ...(wanted.trim() ? { search: wanted.trim() } : {}),
    });
    if ('refused' in answer) throw new ConflictException({ code: refusalCode(answer.refused) });
    return { agents: answer.agents.map(({ agentId, ...agent }) => ({ id: agentId, ...agent })) };
  }

  /**
   * With `targetQueueId` the call leaves at once; with `targetAgentId` the customer waits while the two Agents talk.
   * Asking again with the same `transferId` answers with the request as it is now.
   */
  @Post('interactions/:interactionId/transfers')
  @HttpCode(202)
  @GatewayRoles('agent')
  async request(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body()
    body:
      | { transferId?: unknown; targetQueueId?: unknown; targetAgentId?: unknown; note?: unknown }
      | undefined,
  ) {
    const note = transferNote(body?.note);
    const asked = {
      ...actorOf(request),
      interactionId: uuid(interactionId, 'interactionId'),
      transferId: uuid(body?.transferId, 'transferId'),
      ...(note ? { note } : {}),
    };
    if (body?.targetAgentId === undefined)
      return answered(
        await this.runtime.requestQueueTransfer({
          ...asked,
          targetQueueId: uuid(body?.targetQueueId, 'targetQueueId'),
        }),
      );
    if (body.targetQueueId !== undefined)
      throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'targetQueueId' });
    return answered(
      await this.runtime.requestConsult({
        ...asked,
        targetAgentId: uuid(body.targetAgentId, 'targetAgentId'),
      }),
    );
  }

  /** The first Agent completes it or goes back to the customer; the second one leaves. Past that step: no effect. */
  @Post('transfers/:transferId/:action')
  @HttpCode(202)
  @GatewayRoles('agent')
  async act(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('transferId') transferId: string,
    @Param('action') action: string,
  ) {
    if (!Object.hasOwn(ACTIONS, action)) throw new NotFoundException();
    return answered(
      await this.runtime.consultAction({
        ...actorOf(request),
        transferId: uuid(transferId, 'transferId'),
        action: ACTIONS[action as keyof typeof ACTIONS],
      }),
    );
  }
}

const refusalCode = (refused: string) =>
  refused.startsWith('TRANSFER_') ? refused : `TRANSFER_${refused}`;

function answered(answer: ManagedVoiceTransferAnswer) {
  if ('refused' in answer) throw new ConflictException({ code: refusalCode(answer.refused) });
  return answer;
}

function actorOf(request: AuthenticatedGatewayRequest): { tenantId: string; agentId: string } {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  const { tenantId, userId } = request.gatewayIdentity;
  return { tenantId, agentId: userId };
}

/**
 * What the Workspace shows of transfers on the call the Agent holds. The caller has checked that it is their work.
 * - `transferable`: whether this kind of call can be sent on, not whether it can be now (that takes an ACTIVE call and
 *   a deployment with transfer on); absent for a call outside the managed runtime
 * - `transferKinds`: the ways the queue of the call leaves open (T6); none = its Agents do not transfer calls
 * - `transfer`: the Agent's latest request on this call
 * - `transferredFrom`: who sent the call here; the note only once the Agent has answered
 */
export async function readCallTransfers(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  agentId: string,
  interaction: { id: string; state: string },
) {
  const call = await transaction.voiceManagedCall.findUnique({
    where: { tenantId_interactionId: { tenantId, interactionId: interaction.id } },
    select: { kind: true },
  });
  if (!call) return {};
  const [own, arrived] = [
    await transaction.voiceTransfer.findFirst({
      where: { tenantId, fromInteractionId: interaction.id, requestedByAgentId: agentId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
    await transaction.voiceTransfer.findFirst({
      where: { tenantId, newInteractionId: interaction.id },
    }),
  ];
  const work = await transaction.interaction.findFirst({
    where: { tenantId, id: interaction.id },
    select: { queueId: true },
  });
  const policy =
    work?.queueId &&
    (await transaction.voiceManagedQueuePolicy.findUnique({
      where: { tenantId_queueId: { tenantId, queueId: work.queueId } },
      select: { transferQueues: true, transferAgents: true },
    }));
  const ability = {
    transferable: call.kind === 'INBOUND',
    transferKinds: [
      ...(policy && policy.transferQueues === 'NONE' ? [] : ['QUEUE']),
      ...(policy && policy.transferAgents === 'NONE' ? [] : ['CONSULT']),
    ],
  };
  if (!own && !arrived) return ability;
  const target = own?.targetAgentId
    ? await transaction.user.findFirst({
        where: { tenantId, id: own.targetAgentId },
        select: { displayName: true },
      })
    : null;
  const names = async (agent: string | undefined, queues: (string | null | undefined)[]) => ({
    agent: agent
      ? await transaction.user.findFirst({
          where: { tenantId, id: agent },
          select: { displayName: true },
        })
      : null,
    queues: new Map(
      (
        await transaction.queue.findMany({
          where: { tenantId, id: { in: queues.filter((id): id is string => !!id) } },
          select: { id: true, name: true },
        })
      ).map((queue) => [queue.id, queue.name]),
    ),
  });
  const source =
    arrived &&
    (await transaction.interaction.findFirst({
      where: { tenantId, id: arrived.fromInteractionId },
      select: { queueId: true },
    }));
  const { agent, queues } = await names(arrived?.requestedByAgentId, [
    own?.targetQueueId,
    source?.queueId,
  ]);
  return {
    ...ability,
    ...(own
      ? {
          transfer: {
            id: own.id,
            kind: own.kind,
            status: own.status,
            reason: own.reason,
            queueName: queues.get(own.targetQueueId ?? '') ?? null,
            agentName: target?.displayName ?? null,
            // since when the customer waits; the two may talk for a limited time
            customerHeldAt: own.customerHeldAt?.toISOString() ?? null,
          },
        }
      : {}),
    ...(arrived
      ? {
          transferredFrom: {
            agentName: agent?.displayName ?? null,
            queueName: queues.get(source?.queueId ?? '') ?? null,
            note: interaction.state === 'ASSIGNED' ? null : arrived.note,
          },
        }
      : {}),
  };
}

/** What the Workspace shows the Agent a colleague calls before a transfer; the note once they have answered. */
export async function readConsult(
  transaction: Prisma.TransactionClient,
  tenantId: string,
  agentId: string,
) {
  const consult = await openConsultOf(transaction, tenantId, agentId);
  // not called yet: the customer is still being put on hold
  if (!consult?.consultLegUuid) return null;
  const [colleague, work] = [
    await transaction.user.findFirst({
      where: { tenantId, id: consult.requestedByAgentId },
      select: { displayName: true },
    }),
    await transaction.interaction.findFirst({
      where: { tenantId, id: consult.fromInteractionId },
      select: { queue: { select: { name: true } } },
    }),
  ];
  return {
    id: consult.id,
    status: consult.status,
    agentName: colleague?.displayName ?? null,
    queueName: work?.queue?.name ?? null,
    note: consult.status === 'RINGING' ? null : consult.note,
  };
}
