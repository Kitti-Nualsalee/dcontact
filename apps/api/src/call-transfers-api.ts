/**
 * #1267 (ADR-043): an Agent sends the call in hand to another queue.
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
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Prisma, PrismaClient } from '@d-contact/db';
import { ManagedVoiceRuntime } from '@d-contact/router';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const CALL_TRANSFERS_DATABASE = Symbol('CALL_TRANSFERS_DATABASE');
export const TRANSFER_NOTE_MAX = 1000;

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

@Controller('api/v1/workspace/agent/interactions/:interactionId')
export class CallTransfersController {
  private readonly runtime: ManagedVoiceRuntime;

  constructor(@Inject(CALL_TRANSFERS_DATABASE) database: PrismaClient) {
    this.runtime = new ManagedVoiceRuntime(
      database,
      { execute: () => Promise.reject(new Error('the API does not dispatch voice commands')) },
      database,
    );
  }

  @Get('transfer-targets')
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

  /** Asking again with the same `transferId` answers with the request as it is now. */
  @Post('transfers')
  @HttpCode(202)
  @GatewayRoles('agent')
  async request(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body() body: { transferId?: unknown; targetQueueId?: unknown; note?: unknown } | undefined,
  ) {
    const note = transferNote(body?.note);
    const answer = await this.runtime.requestQueueTransfer({
      ...actorOf(request),
      interactionId: uuid(interactionId, 'interactionId'),
      transferId: uuid(body?.transferId, 'transferId'),
      targetQueueId: uuid(body?.targetQueueId, 'targetQueueId'),
      ...(note ? { note } : {}),
    });
    if ('refused' in answer) throw new ConflictException({ code: refusalCode(answer.refused) });
    return answer;
  }
}

const refusalCode = (refused: string) =>
  refused.startsWith('TRANSFER_') ? refused : `TRANSFER_${refused}`;

function actorOf(request: AuthenticatedGatewayRequest): { tenantId: string; agentId: string } {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  const { tenantId, userId } = request.gatewayIdentity;
  return { tenantId, agentId: userId };
}

/**
 * What the Workspace shows of transfers on the call the Agent holds. The caller has checked that it is their work.
 * - `transferable`: whether this kind of call can be sent on, not whether it can be now (that takes an ACTIVE call and
 *   a deployment with transfer on); absent for a call outside the managed runtime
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
  const transferable = call.kind === 'INBOUND';
  if (!own && !arrived) return { transferable };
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
    transferable,
    ...(own
      ? {
          transfer: {
            id: own.id,
            status: own.status,
            reason: own.reason,
            queueName: queues.get(own.targetQueueId ?? '') ?? null,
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
