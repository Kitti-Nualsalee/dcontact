import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { canUseInternalChat } from './internal-chat-access.js';

export const INTERNAL_CHAT_DATABASE = Symbol('INTERNAL_CHAT_DATABASE');
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const PAGE_SIZE = 50;

@Controller('api/v1/internal-chat')
export class InternalChatController {
  constructor(@Inject(INTERNAL_CHAT_DATABASE) private readonly database: PrismaClient) {}

  private run<T>(
    request: AuthenticatedGatewayRequest,
    work: (tx: Prisma.TransactionClient, tenantId: string, actor: string) => Promise<T>,
  ) {
    if (!request.gatewayIdentity) throw new UnauthorizedException();
    const { tenantId, userId } = request.gatewayIdentity;
    return withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      if (!(await canUseInternalChat(tx, tenantId, userId))) throw new ForbiddenException();
      await tx.$queryRaw`SELECT set_config('app.chat_user_id', ${userId}, true)`;
      return work(tx, tenantId, userId);
    });
  }

  @Header('Cache-Control', 'no-store')
  @Post('people/search')
  search(@Req() request: AuthenticatedGatewayRequest, @Body() input: { query?: unknown }) {
    const query = input?.query;
    if (typeof query !== 'string' || query.length > 100) throw new BadRequestException();
    const keyword = query.trim().replace(/[\\%_]/g, '\\$&');
    return this.run(request, (tx, tenantId, actor) =>
      tx.user
        .findMany({
          where: {
            tenantId,
            isActive: true,
            id: { not: actor },
            ...(keyword
              ? {
                  OR: [
                    { displayName: { contains: keyword, mode: 'insensitive' } },
                    {
                      team: { is: { tenantId, name: { contains: keyword, mode: 'insensitive' } } },
                    },
                  ],
                }
              : {}),
          },
          select: { id: true, displayName: true, team: { select: { name: true, tenantId: true } } },
          orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
          take: PAGE_SIZE,
        })
        .then((people) =>
          people.map(({ id, displayName, team }) => ({
            id,
            displayName,
            team: team?.tenantId === tenantId ? team.name : null,
          })),
        ),
    );
  }

  @Header('Cache-Control', 'no-store')
  @Get('conversations')
  conversations(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(
      request,
      (tx, tenantId, actor) =>
        tx.$queryRaw`
        SELECT u.id, u.display_name AS "displayName"
        FROM (
          SELECT CASE WHEN sender_id = ${actor}::uuid THEN recipient_id ELSE sender_id END AS peer,
                 max(created_at) AS latest
          FROM ic_direct_messages
          WHERE tenant_id = ${tenantId}::uuid
            AND (sender_id = ${actor}::uuid OR recipient_id = ${actor}::uuid)
          GROUP BY 1
        ) recent
        JOIN users u ON u.tenant_id = ${tenantId}::uuid AND u.id = recent.peer AND u.is_active
        ORDER BY recent.latest DESC, u.id
        LIMIT ${PAGE_SIZE}`,
    );
  }

  @Header('Cache-Control', 'no-store')
  @Get('conversations/:peerId')
  history(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('peerId') peerId: string,
    @Query('before') before?: string,
  ) {
    if (
      before !== undefined &&
      (typeof before !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_[0-9a-f-]{36}_[0-9a-f-]{36}$/i.test(before))
    )
      throw new BadRequestException();
    const [time, sender, message] = before?.split('_') ?? [];
    if (
      before &&
      (!Number.isFinite(Date.parse(time!)) || !UUID.test(sender!) || !UUID.test(message!))
    )
      throw new BadRequestException();
    return this.run(request, async (tx, tenantId, actor) => {
      await requirePeer(tx, tenantId, actor, peerId);
      const page = before
        ? Prisma.sql`AND (created_at, sender_id, client_message_id) < (${time}::timestamptz, ${sender}::uuid, ${message}::uuid)`
        : Prisma.empty;
      const rows = await tx.$queryRaw<Message[]>`
        SELECT sender_id AS "senderId", client_message_id AS "id", body, created_at AS "createdAt"
        FROM ic_direct_messages
        WHERE tenant_id = ${tenantId}::uuid
          AND ((sender_id = ${actor}::uuid AND recipient_id = ${peerId}::uuid)
            OR (sender_id = ${peerId}::uuid AND recipient_id = ${actor}::uuid))
          ${page}
        ORDER BY created_at DESC, sender_id DESC, client_message_id DESC
        LIMIT ${PAGE_SIZE + 1}`;
      const messages = rows.slice(0, PAGE_SIZE);
      const last = messages.at(-1);
      return {
        actorId: actor,
        before:
          rows.length > PAGE_SIZE && last
            ? [last.createdAt.toISOString(), last.senderId, last.id].join('_')
            : null,
        messages: messages.reverse(),
      };
    });
  }

  @Post('conversations/:peerId')
  send(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('peerId') peerId: string,
    @Body() input: { id?: unknown; body?: unknown },
  ) {
    const id = input?.id;
    const body = typeof input?.body === 'string' ? input.body.trim() : '';
    if (
      typeof id !== 'string' ||
      !UUID.test(id) ||
      !body ||
      body.length > 4000 ||
      body.includes('\0')
    )
      throw new BadRequestException();
    return this.run(request, async (tx, tenantId, actor) => {
      await requirePeer(tx, tenantId, actor, peerId);
      await tx.$executeRaw`
        INSERT INTO ic_direct_messages (tenant_id, sender_id, recipient_id, client_message_id, body)
        VALUES (${tenantId}::uuid, ${actor}::uuid, ${peerId}::uuid, ${id}::uuid, ${body})
        ON CONFLICT (tenant_id, sender_id, client_message_id) DO NOTHING`;
      const [saved] = await tx.$queryRaw<(Message & { recipientId: string })[]>`
        SELECT sender_id AS "senderId", recipient_id AS "recipientId", client_message_id AS "id",
               body, created_at AS "createdAt"
        FROM ic_direct_messages
        WHERE tenant_id = ${tenantId}::uuid AND sender_id = ${actor}::uuid AND client_message_id = ${id}::uuid`;
      if (!saved || saved.recipientId !== peerId.toLowerCase() || saved.body !== body)
        throw new ConflictException();
      const { senderId, createdAt } = saved;
      return { id: saved.id, senderId, body, createdAt };
    });
  }
}

type Message = { id: string; senderId: string; body: string; createdAt: Date };

async function requirePeer(
  tx: Prisma.TransactionClient,
  tenantId: string,
  actor: string,
  peer: string,
) {
  if (!UUID.test(peer) || actor.toLowerCase() === peer.toLowerCase()) throw new NotFoundException();
  if (
    !(await tx.user.findFirst({
      where: { id: peer, tenantId, isActive: true },
      select: { id: true },
    }))
  )
    throw new NotFoundException();
}
