import { randomUUID } from 'node:crypto';
import {
  attachMessageFiles,
  auditChatAttachment,
  chatFileView,
  chatObjectKey,
  INTERNAL_CHAT_MEDIA,
  reserveChatFile,
} from './internal-chat-files.js';
import {
  canPreviewChatFile,
  CHAT_FILE_MAX,
  chatFileType,
  chatGrantSubject,
  digestChatFile,
  validChatFileGrant,
  type InternalChatMedia,
} from './internal-chat-media.js';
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
  Optional,
  PayloadTooLargeException,
  ServiceUnavailableException,
  StreamableFile,
  UnsupportedMediaTypeException,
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
  constructor(
    @Inject(INTERNAL_CHAT_DATABASE) private readonly database: PrismaClient,
    @Optional() @Inject(INTERNAL_CHAT_MEDIA) private readonly media?: InternalChatMedia,
  ) {}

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

  @Post('attachments/:kind/:scope')
  async uploadFile(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('kind') kind: string,
    @Param('scope') scope: string,
  ) {
    const media = this.requireMedia();
    if (!['team', 'direct'].includes(kind)) throw new NotFoundException();
    const teamMessage = kind === 'team';
    const authorize = teamMessage ? requireTeam : requirePeer;
    await this.run(request, (tx, tenantId, actor) => authorize(tx, tenantId, actor, scope));
    const fileName = chatUploadName(request.headers['x-chat-file-name']);
    const bytes = await readChatUpload(request);
    const contentType = chatFileType(fileName, bytes);
    if (!contentType) throw new UnsupportedMediaTypeException();
    const id = randomUUID();
    const key = await this.run(request, async (tx, tenantId, actor) => {
      await authorize(tx, tenantId, actor, scope);
      await reserveChatFile(tx, {
        tenantId,
        id,
        uploaderId: actor,
        scopeId: scope,
        teamMessage,
        fileName,
        contentType,
        sizeBytes: bytes.length,
        sha256: digestChatFile(bytes),
        state: 'UPLOADING',
      });
      return chatObjectKey(tenantId, id);
    });
    try {
      await media.put(key, bytes);
    } catch {
      throw new ServiceUnavailableException();
    }
    return this.run(request, async (tx, tenantId, actor) => {
      await authorize(tx, tenantId, actor, scope);
      const file = await tx.internalChatAttachment.update({
        where: { tenantId_id: { tenantId, id } },
        data: { state: 'PENDING_SCAN' },
        select: chatFileView,
      });
      await auditChatAttachment(tx, tenantId, actor, id, 'UPLOAD', chatClientAddress(request));
      return file;
    });
  }

  @Header('Cache-Control', 'private, no-store')
  @Get('attachments/:id/grant')
  grantFile(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Query('purpose') purpose?: unknown,
  ) {
    const media = this.requireMedia();
    const preview = isPreview(purpose);
    return this.run(request, async (tx, tenantId, actor) => {
      const file = await requireReadableAttachment(tx, tenantId, actor, id);
      if (preview && !canPreviewChatFile(file.contentType))
        throw new UnsupportedMediaTypeException();
      const expires = Date.now() + 5 * 60_000;
      const url = new URL(`/api/v1/internal-chat/attachments/${id}/download`, media.origin);
      url.searchParams.set('expires', String(expires));
      url.searchParams.set(
        'signature',
        media.sign(chatGrantSubject(tenantId, actor, id, preview), expires),
      );
      if (preview) url.searchParams.set('purpose', 'preview');
      return { url: url.href };
    });
  }

  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @Get('attachments/:id/download')
  async downloadFile(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Query('expires') expires: string,
    @Query('signature') signature: string,
    @Query('purpose') purpose?: unknown,
  ) {
    const media = this.requireMedia();
    const preview = isPreview(purpose);
    const file = await this.run(request, async (tx, tenantId, actor) => {
      const subject = chatGrantSubject(tenantId, actor, id, preview);
      if (!validChatFileGrant(media, subject, Number(expires), signature))
        throw new NotFoundException();
      return requireReadableAttachment(tx, tenantId, actor, id);
    });
    const bytes = await media.get(chatObjectKey(file.tenantId, id)).catch(() => {
      throw new ServiceUnavailableException();
    });
    if (digestChatFile(bytes) !== file.sha256) throw new ServiceUnavailableException();
    await this.run(request, async (tx, tenantId, actor) => {
      await requireReadableAttachment(tx, tenantId, actor, id);
      const action = preview ? 'PREVIEW' : 'DOWNLOAD';
      await auditChatAttachment(tx, tenantId, actor, id, action, chatClientAddress(request));
    });
    const name = encodeURIComponent(file.fileName).replace(
      /['()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16)}`,
    );
    // Always an opaque attachment, also for a preview: the page that asked decides the type it shows
    return new StreamableFile(bytes, {
      type: 'application/octet-stream',
      disposition: `attachment; filename*=UTF-8''${name}`,
      length: bytes.byteLength,
    });
  }

  private requireMedia(): InternalChatMedia {
    if (!this.media) throw new ServiceUnavailableException();
    return this.media;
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
      const binding = this.media
        ? await tx.tenantPlanBinding.findUnique({
            where: { tenantId },
            select: { entitlements: true },
          })
        : undefined;
      const flags = binding?.entitlements;
      const attachments = Boolean(
        this.media &&
        flags &&
        typeof flags === 'object' &&
        !Array.isArray(flags) &&
        flags.module_collab_attachments !== false,
      );
      return { count: result?.count ?? 0, attachments };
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
      return historyPage(tx, tenantId, actor, rows, false);
    });
  }

  @Post('conversations/:peerId')
  send(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('peerId') peerId: string,
    @Body() input: { id?: unknown; body?: unknown; attachments?: unknown },
  ) {
    const { id, body, ids } = parseMessage(input);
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
      const attachments = await attachMessageFiles(tx, {
        tenantId,
        uploaderId: actor,
        scopeId: peerId,
        teamMessage: false,
        ids,
        messageId: saved.id,
        fresh: Boolean(inserted),
        sentAt: saved.createdAt,
      });
      const { senderId, createdAt } = saved;
      return {
        id: saved.id,
        senderId,
        body,
        createdAt,
        ...(attachments.length ? { attachments } : {}),
      };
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
      return historyPage(tx, tenantId, actor, rows, true);
    });
  }

  @Post('teams/:teamId')
  teamSend(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('teamId') teamId: string,
    @Body() input: { id?: unknown; body?: unknown; attachments?: unknown },
  ) {
    const { id, body, ids } = parseMessage(input);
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
      const attachments = await attachMessageFiles(tx, {
        tenantId,
        uploaderId: actor,
        scopeId: teamId,
        teamMessage: true,
        ids,
        messageId: saved.id,
        fresh: Boolean(inserted),
        sentAt: saved.createdAt,
      });
      const { senderId, createdAt } = saved;
      return {
        id: saved.id,
        senderId,
        body,
        createdAt,
        ...(attachments.length ? { attachments } : {}),
      };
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

async function historyPage(
  tx: Prisma.TransactionClient,
  tenantId: string,
  actorId: string,
  rows: Message[],
  teamMessage: boolean,
) {
  const messages = rows.slice(0, PAGE_SIZE);
  const last = messages.at(-1);
  const files = messages.length
    ? await tx.internalChatAttachment.findMany({
        where: {
          tenantId,
          teamMessage,
          OR: messages.map(({ id, senderId }) => ({ messageId: id, uploaderId: senderId })),
        },
        select: { ...chatFileView, uploaderId: true, messageId: true },
        orderBy: { id: 'asc' },
      })
    : [];
  return {
    actorId,
    before:
      rows.length > PAGE_SIZE && last
        ? [last.createdAt.toISOString(), last.senderId, last.id].join('_')
        : null,
    messages: messages.reverse().map((message) => {
      const attachments = files
        .filter((file) => file.messageId === message.id && file.uploaderId === message.senderId)
        .map(({ id, fileName, contentType, state, sizeBytes }) => ({
          id,
          fileName,
          contentType,
          state,
          sizeBytes,
        }));
      return attachments.length ? { ...message, attachments } : message;
    }),
  };
}

function parseMessage(input: { id?: unknown; body?: unknown; attachments?: unknown }) {
  const id = input?.id;
  const body = typeof input?.body === 'string' ? input.body.trim() : '';
  const attachments = input?.attachments ?? [];
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    body.length > 4000 ||
    body.includes('\x00') ||
    !Array.isArray(attachments) ||
    attachments.length > 5 ||
    !attachments.every((value) => typeof value === 'string' && UUID.test(value)) ||
    (!body && !attachments.length)
  )
    throw new BadRequestException();
  const ids = attachments.map((value: string) => value.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new BadRequestException();
  return { id, body, ids };
}

/** The visitor's address behind the proxy, as for the other public routes, for the file audit */
function chatClientAddress(request: AuthenticatedGatewayRequest) {
  const forwarded = request.headers?.['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return first || request.socket?.remoteAddress;
}

function isPreview(purpose: unknown) {
  if (purpose !== undefined && purpose !== 'preview') throw new BadRequestException();
  return purpose === 'preview';
}

async function requireReadableAttachment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  actor: string,
  id: string,
) {
  if (!UUID.test(id)) throw new NotFoundException();
  const file = await tx.internalChatAttachment.findFirst({
    where: {
      tenantId,
      id,
      state: 'READY',
      messageId: { not: null },
      expiresAt: { gt: new Date() },
    },
  });
  if (!file) throw new NotFoundException();
  // Checked here as well as in RLS: a connection that bypasses RLS must not hand a DM file to a third person
  if (!file.teamMessage && actor !== file.uploaderId && actor !== file.scopeId)
    throw new NotFoundException();
  if (file.teamMessage) await requireTeam(tx, tenantId, actor, file.scopeId);
  else
    await requirePeer(
      tx,
      tenantId,
      actor,
      file.uploaderId === actor ? file.scopeId : file.uploaderId,
    );
  return file;
}

function chatUploadName(value: string | string[] | undefined) {
  try {
    const name = typeof value === 'string' ? decodeURIComponent(value).normalize('NFC').trim() : '';
    if (
      name.length > 0 &&
      name.length <= 180 &&
      ![...name].some((char) => char < ' ' || ['/', '\\'].includes(char))
    )
      return name;
  } catch {}
  throw new BadRequestException();
}

async function readChatUpload(request: AuthenticatedGatewayRequest): Promise<Buffer> {
  if (request.headers['content-type'] !== 'application/octet-stream')
    throw new UnsupportedMediaTypeException();
  if (Number(request.headers['content-length']) > CHAT_FILE_MAX) {
    request.resume();
    throw new PayloadTooLargeException();
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    length += bytes.length;
    if (length > CHAT_FILE_MAX) {
      request.resume();
      throw new PayloadTooLargeException();
    }
    chunks.push(bytes);
  }
  if (!length) throw new BadRequestException();
  return Buffer.concat(chunks, length);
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
