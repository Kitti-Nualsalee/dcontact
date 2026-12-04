import { recordChatEvent } from './internal-chat-events.js';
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
        SELECT u.id, u.display_name AS "displayName",
               recent.unread
        FROM (
          SELECT CASE WHEN m.sender_id = ${actor}::uuid THEN m.recipient_id ELSE m.sender_id END AS peer,
                 max(m.created_at) AS latest,
                 count(*) FILTER (WHERE m.recipient_id = ${actor}::uuid
                   AND r.client_message_id IS NULL)::int AS unread
          FROM ic_direct_messages m
          LEFT JOIN ic_message_reads r ON r.tenant_id = m.tenant_id AND r.user_id = ${actor}::uuid
            AND NOT r.team_message AND r.sender_id = m.sender_id
            AND r.client_message_id = m.client_message_id
          WHERE m.tenant_id = ${tenantId}::uuid
            AND (m.sender_id = ${actor}::uuid OR m.recipient_id = ${actor}::uuid)
          GROUP BY 1
        ) recent
        JOIN users u ON u.tenant_id = ${tenantId}::uuid AND u.id = recent.peer AND u.is_active
        ORDER BY recent.latest DESC, u.id
        LIMIT ${PAGE_SIZE}`,
    );
  }

  @Header('Cache-Control', 'no-store')
  @Get('unread')
  unread(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(request, async (tx, tenantId, actor) => {
      const [result] = await tx.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM (
          SELECT false AS team_message, m.sender_id, m.client_message_id
          FROM ic_direct_messages m
          JOIN users sender ON sender.tenant_id = m.tenant_id AND sender.id = m.sender_id AND sender.is_active
          WHERE m.tenant_id = ${tenantId}::uuid AND m.recipient_id = ${actor}::uuid
          UNION ALL
          SELECT true AS team_message, m.sender_id, m.client_message_id
          FROM ic_team_messages m
          JOIN users viewer ON viewer.tenant_id = m.tenant_id AND viewer.id = ${actor}::uuid AND viewer.team_id = m.team_id
          WHERE m.tenant_id = ${tenantId}::uuid AND m.sender_id <> ${actor}::uuid
        ) pending
        WHERE NOT EXISTS (
          SELECT 1 FROM ic_message_reads r
          WHERE r.tenant_id = ${tenantId}::uuid AND r.user_id = ${actor}::uuid
            AND r.team_message = pending.team_message AND r.sender_id = pending.sender_id
            AND r.client_message_id = pending.client_message_id
        )`;
      return { count: result?.count ?? 0 };
    });
  }

  @Header('Cache-Control', 'no-store')
  @Get('conversations/:peerId')
  history(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('peerId') peerId: string,
    @Query('before') before?: string,
  ) {
    const page = historyBoundary(before);
    return this.run(request, async (tx, tenantId, actor) => {
      await requirePeer(tx, tenantId, actor, peerId);
      const rows = await tx.$queryRaw<Message[]>`
        SELECT sender_id AS "senderId", client_message_id AS "id", body, created_at AS "createdAt"
        FROM ic_direct_messages m
        WHERE tenant_id = ${tenantId}::uuid
          AND ((sender_id = ${actor}::uuid AND recipient_id = ${peerId}::uuid)
            OR (sender_id = ${peerId}::uuid AND recipient_id = ${actor}::uuid))
          ${page}
        ORDER BY created_at DESC, sender_id DESC, client_message_id DESC
        LIMIT ${PAGE_SIZE + 1}`;
      return historyPage(actor, rows);
    });
  }

  @Post('conversations/:peerId')
  send(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('peerId') peerId: string,
    @Body() input: { id?: unknown; body?: unknown },
  ) {
    const { id, body } = parseMessage(input);
    return this.run(request, async (tx, tenantId, actor) => {
      await requirePeer(tx, tenantId, actor, peerId);
      const inserted = await tx.$executeRaw`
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
      if (inserted) {
        await recordChatEvent(tx, tenantId, 'message.sent', {
          audience: 'user',
          audienceId: peerId,
        });
        await recordChatEvent(tx, tenantId, 'message.sent', {
          audience: 'user',
          audienceId: actor,
        });
      }
      const { senderId, createdAt } = saved;
      return { id: saved.id, senderId, body, createdAt };
    });
  }

  @Header('Cache-Control', 'no-store')
  @Get('teams')
  teams(@Req() request: AuthenticatedGatewayRequest) {
    return this.run(
      request,
      (tx, tenantId, actor) => tx.$queryRaw`
      SELECT t.id, t.name AS "displayName", (
        SELECT count(*)::int FROM ic_team_messages m
        LEFT JOIN ic_message_reads r ON r.tenant_id = m.tenant_id AND r.user_id = ${actor}::uuid
          AND r.team_message AND r.sender_id = m.sender_id AND r.client_message_id = m.client_message_id
        WHERE m.tenant_id = t.tenant_id AND m.team_id = t.id AND m.sender_id <> ${actor}::uuid
          AND r.client_message_id IS NULL
      ) AS unread
      FROM users u
      JOIN teams t ON t.tenant_id = u.tenant_id AND t.id = u.team_id AND t.is_active
      WHERE u.tenant_id = ${tenantId}::uuid AND u.id = ${actor}::uuid AND u.is_active`,
    );
  }

  @Header('Cache-Control', 'no-store')
  @Get('teams/:teamId')
  teamHistory(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('teamId') teamId: string,
    @Query('before') before?: string,
  ) {
    const page = historyBoundary(before);
    return this.run(request, async (tx, tenantId, actor) => {
      await requireTeam(tx, tenantId, actor, teamId);
      const rows = await tx.$queryRaw<Message[]>`
        SELECT m.sender_id AS "senderId", m.client_message_id AS "id",
               m.body, m.created_at AS "createdAt", u.display_name AS "senderName"
        FROM ic_team_messages m
        JOIN users u ON u.tenant_id = m.tenant_id AND u.id = m.sender_id
        WHERE m.tenant_id = ${tenantId}::uuid AND m.team_id = ${teamId}::uuid
          ${page}
        ORDER BY m.created_at DESC, m.sender_id DESC, m.client_message_id DESC
        LIMIT ${PAGE_SIZE + 1}`;
      return historyPage(actor, rows);
    });
  }

  @Post('teams/:teamId')
  teamSend(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('teamId') teamId: string,
    @Body() input: { id?: unknown; body?: unknown },
  ) {
    const { id, body } = parseMessage(input);
    return this.run(request, async (tx, tenantId, actor) => {
      await requireTeam(tx, tenantId, actor, teamId);
      const inserted = await tx.$executeRaw`
        INSERT INTO ic_team_messages (tenant_id, sender_id, team_id, client_message_id, body)
        SELECT u.tenant_id, u.id, t.id, ${id}::uuid, ${body}
        FROM users u
        JOIN teams t ON t.tenant_id = u.tenant_id AND t.id = u.team_id AND t.is_active
        WHERE u.tenant_id = ${tenantId}::uuid AND u.id = ${actor}::uuid AND u.is_active
          AND t.id = ${teamId}::uuid
        ON CONFLICT (tenant_id, sender_id, client_message_id) DO NOTHING`;
      const [saved] = await tx.$queryRaw<(Message & { teamId: string })[]>`
        SELECT sender_id AS "senderId", team_id AS "teamId", client_message_id AS "id",
               body, created_at AS "createdAt"
        FROM ic_team_messages
        WHERE tenant_id = ${tenantId}::uuid AND sender_id = ${actor}::uuid AND client_message_id = ${id}::uuid`;
      if (!saved) await requireTeam(tx, tenantId, actor, teamId);
      if (!saved || saved.teamId !== teamId.toLowerCase() || saved.body !== body)
        throw new ConflictException();
      if (inserted)
        await recordChatEvent(tx, tenantId, 'message.sent', {
          audience: 'team',
          audienceId: teamId,
        });
      const { senderId, createdAt } = saved;
      return { id: saved.id, senderId, body, createdAt };
    });
  }

  @Post('conversations/:peerId/read')
  markDirectRead(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('peerId') peerId: string,
    @Body() input: { messages?: unknown },
  ) {
    return this.markRead(request, peerId, input?.messages, false);
  }

  @Post('teams/:teamId/read')
  markTeamRead(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('teamId') teamId: string,
    @Body() input: { messages?: unknown },
  ) {
    return this.markRead(request, teamId, input?.messages, true);
  }

  private markRead(
    request: AuthenticatedGatewayRequest,
    scope: string,
    input: unknown,
    team: boolean,
  ) {
    if (
      !Array.isArray(input) ||
      input.length === 0 ||
      input.length > PAGE_SIZE ||
      input.some(
        (key) =>
          typeof key?.id !== 'string' ||
          !UUID.test(key.id) ||
          typeof key?.senderId !== 'string' ||
          !UUID.test(key.senderId),
      )
    ) {
      throw new BadRequestException();
    }
    const keys = JSON.stringify(input.map(({ id, senderId }) => ({ id, senderId })));
    return this.run(request, async (tx, tenantId, actor) => {
      if (team) await requireTeam(tx, tenantId, actor, scope);
      else await requirePeer(tx, tenantId, actor, scope);
      const source = team
        ? Prisma.sql`ic_team_messages m WHERE m.team_id = ${scope}::uuid`
        : Prisma.sql`ic_direct_messages m WHERE m.recipient_id = ${actor}::uuid AND m.sender_id = ${scope}::uuid`;
      const inserted = await tx.$executeRaw`
        INSERT INTO ic_message_reads (tenant_id, user_id, team_message, sender_id, client_message_id)
        SELECT m.tenant_id, ${actor}::uuid, ${team}, m.sender_id, m.client_message_id
        FROM ${source}
          AND m.tenant_id = ${tenantId}::uuid AND m.sender_id <> ${actor}::uuid
          AND EXISTS (
            SELECT 1 FROM jsonb_to_recordset(${keys}::jsonb) AS seen(id uuid, "senderId" uuid)
            WHERE seen.id = m.client_message_id AND seen."senderId" = m.sender_id
          )
        ON CONFLICT DO NOTHING`;
      if (inserted)
        await recordChatEvent(tx, tenantId, 'message.read', {
          audience: 'user',
          audienceId: actor,
        });
      return { ok: true };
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

function historyBoundary(before?: string) {
  if (before === undefined) return Prisma.empty;
  if (
    typeof before !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_[0-9a-f-]{36}_[0-9a-f-]{36}$/i.test(before)
  )
    throw new BadRequestException();
  const [time, sender, message] = before.split('_');
  if (
    !time ||
    !sender ||
    !message ||
    !Number.isFinite(Date.parse(time)) ||
    !UUID.test(sender) ||
    !UUID.test(message)
  )
    throw new BadRequestException();
  return Prisma.sql`AND (m.created_at, m.sender_id, m.client_message_id) < (${time}::timestamptz, ${sender}::uuid, ${message}::uuid)`;
}

function historyPage(actorId: string, rows: Message[]) {
  const messages = rows.slice(0, PAGE_SIZE);
  const last = messages.at(-1);
  return {
    actorId,
    before:
      rows.length > PAGE_SIZE && last
        ? [last.createdAt.toISOString(), last.senderId, last.id].join('_')
        : null,
    messages: messages.reverse(),
  };
}

function parseMessage(input: { id?: unknown; body?: unknown }) {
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
  return { id, body };
}

async function requireTeam(
  tx: Prisma.TransactionClient,
  tenantId: string,
  actor: string,
  teamId: string,
) {
  if (
    !UUID.test(teamId) ||
    !(await tx.user.findFirst({
      where: {
        tenantId,
        id: actor,
        isActive: true,
        teamId,
        team: { is: { tenantId, isActive: true } },
      },
      select: { id: true },
    }))
  )
    throw new NotFoundException();
}
