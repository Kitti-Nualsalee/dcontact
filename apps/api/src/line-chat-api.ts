/**
 * #1054: LINE chat routes. LINE calls the webhook without a user (the channel's signature is the proof);
 * the Console reads and saves the channel settings with the Admin's token.
 */
import type { ServerResponse } from 'node:http';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
  type RawBodyRequest,
} from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import type { AccountSecretBox } from './account-identity.js';
import { GatewayPublic, GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import {
  clearLineChannelIcon,
  createLineChannel,
  listLineChannels,
  readLineChannel,
  readLineChannelById,
  readLineChannelIcon,
  saveLineChannel,
  setLineChannelIcon,
  updateLineChannel,
} from './line-chat-channel.js';
import { iconUpload, sendIcon } from './webchat-agent-api.js';
import type { LineChatClient } from './line-chat-client.js';
import type { LineChatService } from './line-chat-service.js';
import { WebchatError } from './webchat-errors.js';
import { clientAddress, webchatMapped } from './webchat-public-api.js';
import { WebchatRateLimiter } from './webchat-rate-limit.js';

export const LINE_CHAT_SERVICE = Symbol('LINE_CHAT_SERVICE');
export const LINE_CHAT_DEPENDENCIES = Symbol('LINE_CHAT_DEPENDENCIES');

export interface LineChatDependencies {
  database: PrismaClient;
  box: AccountSecretBox | null;
  client: LineChatClient;
}

function actorOf(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

@Controller('api/v1/line/webhook')
@GatewayPublic()
export class LineChatWebhookController {
  /** checked before the database is touched; LINE's own rate is far below these */
  private readonly limiter = new WebchatRateLimiter();

  constructor(@Inject(LINE_CHAT_SERVICE) private readonly line: LineChatService) {}

  @Post(':tenantId/:channelId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async webhook(
    @Req() request: RawBodyRequest<AuthenticatedGatewayRequest>,
    @Param('tenantId') tenantId: string,
    @Param('channelId') channelId: string,
    @Headers('x-line-signature') signature: unknown,
  ) {
    await webchatMapped(null, async () => {
      const limited =
        this.limiter.consume(`ip:${clientAddress(request)}`, 1200, 60_000) ??
        this.limiter.consume(`channel:${tenantId}:${channelId}`, 3000, 60_000);
      if (limited) throw new WebchatError('RATE_LIMITED', { retryAfterSeconds: limited });
      return this.line.webhook(tenantId, channelId, request.rawBody, signature);
    });
    // LINE reads only the status; the body says nothing about what was stored
    return {};
  }
}

@Controller('api/v1/line/channel')
export class LineChannelController {
  constructor(
    @Inject(LINE_CHAT_DEPENDENCIES) private readonly dependencies: LineChatDependencies,
  ) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest) {
    return webchatMapped(null, () => readLineChannel(this.dependencies.database, actorOf(request)));
  }

  @Put()
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  save(
    @Req() request: AuthenticatedGatewayRequest,
    @Res({ passthrough: true }) response: ServerResponse,
    @Body() body: unknown,
  ) {
    return webchatMapped(response, () =>
      saveLineChannel(
        this.dependencies.database,
        this.dependencies,
        actorOf(request),
        body,
        request.correlationId ?? 'unavailable',
      ),
    );
  }
}

/** #1095 the LINE Official Accounts of a tenant: a list, and one by id with its icon */
@Controller('api/v1/line/channels')
export class LineChannelsController {
  constructor(
    @Inject(LINE_CHAT_DEPENDENCIES) private readonly dependencies: LineChatDependencies,
  ) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return webchatMapped(null, () =>
      listLineChannels(this.dependencies.database, actorOf(request)),
    );
  }

  @Post()
  @GatewayRoles('admin')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  create(
    @Req() request: AuthenticatedGatewayRequest,
    @Res({ passthrough: true }) response: ServerResponse,
    @Body() body: unknown,
  ) {
    return webchatMapped(response, () =>
      createLineChannel(
        this.dependencies.database,
        this.dependencies,
        actorOf(request),
        body,
        request.correlationId ?? 'unavailable',
        // a create seen before answers 200 with the channel that exists
        () => {
          response.statusCode = 200;
        },
      ),
    );
  }

  @Get(':id')
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return webchatMapped(null, () =>
      readLineChannelById(this.dependencies.database, actorOf(request), id),
    );
  }

  @Put(':id')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  save(
    @Req() request: AuthenticatedGatewayRequest,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return webchatMapped(response, () =>
      updateLineChannel(
        this.dependencies.database,
        this.dependencies,
        actorOf(request),
        id,
        body,
        request.correlationId ?? 'unavailable',
      ),
    );
  }

  /** the body is the image itself (`Content-Type: image/png|jpeg|webp`), at most 64 KB */
  @Put(':id/icon')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async setIcon(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return webchatMapped(null, async () =>
      setLineChannelIcon(
        this.dependencies.database,
        actorOf(request),
        id,
        await iconUpload(request),
        request.correlationId ?? 'unavailable',
      ),
    );
  }

  @Delete(':id/icon')
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  clearIcon(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return webchatMapped(null, () =>
      clearLineChannelIcon(
        this.dependencies.database,
        actorOf(request),
        id,
        request.correlationId ?? 'unavailable',
      ),
    );
  }

  @Get(':id/icon')
  @GatewayRoles('admin', 'supervisor')
  async icon(
    @Req() request: AuthenticatedGatewayRequest,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
  ) {
    return webchatMapped(null, async () =>
      sendIcon(
        request,
        response,
        await readLineChannelIcon(this.dependencies.database, actorOf(request), id, 'STAFF'),
      ),
    );
  }
}
