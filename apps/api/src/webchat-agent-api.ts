/**
 * #1044: web chat for the Agent in Workspace and its settings for the Admin in Console.
 * The role in the token opens the route; the service reads the role and ownership from the database again.
 */
import type { ServerResponse } from 'node:http';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { WEBCHAT_SERVICE, webchatMapped } from './webchat-public-api.js';
import type { WebchatService } from './webchat-service.js';
import {
  clearWebchatWidgetIcon,
  createWebchatWidget,
  listWebchatWidgets,
  readWebchatWidget,
  readWebchatWidgetById,
  readWebchatWidgetIcon,
  saveWebchatWidget,
  setWebchatWidgetIcon,
  updateWebchatWidget,
} from './webchat-widget.js';
import { iconHeaders, readIconBody } from './chat-channel-common.js';
import { readLineChannelIcon } from './line-chat-channel.js';
import { readChatSettings, saveChatSettings } from './chat-settings.js';

export const WEBCHAT_DATABASE = Symbol('WEBCHAT_DATABASE');

function actorOf(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

/** answers an icon read: the image, 304 when the caller already has it, 404 when the channel has none */
export function sendIcon(
  request: AuthenticatedGatewayRequest,
  response: ServerResponse,
  icon: { bytes: Uint8Array; mime: string; updatedAt: Date } | null,
) {
  if (!icon) throw new NotFoundException();
  const headers = iconHeaders(icon.mime, icon.updatedAt);
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  if (request.headers['if-none-match'] === headers.ETag) {
    response.statusCode = 304;
    return;
  }
  return new StreamableFile(Buffer.from(icon.bytes), {
    type: icon.mime,
    length: icon.bytes.length,
  });
}

function headerOf(request: AuthenticatedGatewayRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** the raw image of an icon upload, read with a cap; the type is decided from the bytes later */
export async function iconUpload(request: AuthenticatedGatewayRequest) {
  const length = headerOf(request, 'content-length');
  const bytes = await readIconBody(request, length === undefined ? undefined : Number(length));
  return { bytes, declaredType: headerOf(request, 'content-type') ?? null };
}

@Controller('api/v1/workspace/agent/webchat')
@GatewayRoles('agent')
export class WebchatAgentController {
  constructor(
    @Inject(WEBCHAT_SERVICE) private readonly webchat: WebchatService,
    @Inject(WEBCHAT_DATABASE) private readonly database: PrismaClient,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  chats(@Req() request: AuthenticatedGatewayRequest) {
    return webchatMapped(null, () => this.webchat.agentChats(actorOf(request)));
  }

  /** #1095 the icon of the channel a chat came in through, for the chat list */
  @Get('channels/:kind/:channelId/icon')
  async channelIcon(
    @Req() request: AuthenticatedGatewayRequest,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('kind') kind: string,
    @Param('channelId') channelId: string,
  ) {
    if (kind !== 'webchat' && kind !== 'line') throw new NotFoundException();
    const actor = actorOf(request);
    return webchatMapped(null, async () => {
      const icon =
        kind === 'webchat'
          ? await readWebchatWidgetIcon(this.database, actor, channelId, 'AGENT')
          : await readLineChannelIcon(this.database, actor, channelId, 'AGENT');
      return sendIcon(request, response, icon);
    });
  }

  @Get(':interactionId/messages')
  @Header('Cache-Control', 'no-store')
  messages(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Query('after') after: unknown,
  ) {
    return webchatMapped(null, () =>
      this.webchat.agentMessages(actorOf(request), interactionId, after),
    );
  }

  /** #1054 the delivery state of the Agent's LINE messages */
  @Get(':interactionId/deliveries')
  @Header('Cache-Control', 'no-store')
  deliveries(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    return webchatMapped(null, () => this.webchat.agentDeliveries(actorOf(request), interactionId));
  }

  @Post(':interactionId/accept')
  @HttpCode(200)
  accept(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
  ) {
    return webchatMapped(null, () => this.webchat.agentAccept(actorOf(request), interactionId));
  }

  @Post(':interactionId/messages')
  @HttpCode(201)
  send(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('interactionId') interactionId: string,
    @Body() body: unknown,
  ) {
    return webchatMapped(null, () => this.webchat.agentSend(actorOf(request), interactionId, body));
  }

  @Post(':interactionId/end')
  @HttpCode(200)
  end(@Req() request: AuthenticatedGatewayRequest, @Param('interactionId') interactionId: string) {
    return webchatMapped(null, () => this.webchat.agentEnd(actorOf(request), interactionId));
  }
}

@Controller('api/v1/webchat/widget')
export class WebchatWidgetController {
  constructor(@Inject(WEBCHAT_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest) {
    return webchatMapped(null, () => readWebchatWidget(this.database, actorOf(request)));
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
      saveWebchatWidget(
        this.database,
        actorOf(request),
        body,
        request.correlationId ?? 'unavailable',
      ),
    );
  }
}

/** #1095 the web chat widgets of a tenant: a list, and one by id with its icon */
@Controller('api/v1/webchat/widgets')
export class WebchatWidgetsController {
  constructor(@Inject(WEBCHAT_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return webchatMapped(null, () => listWebchatWidgets(this.database, actorOf(request)));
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
      createWebchatWidget(
        this.database,
        actorOf(request),
        body,
        request.correlationId ?? 'unavailable',
        // a create seen before answers 200 with the widget that exists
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
    return webchatMapped(null, () => readWebchatWidgetById(this.database, actorOf(request), id));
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
      updateWebchatWidget(
        this.database,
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
      setWebchatWidgetIcon(
        this.database,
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
      clearWebchatWidgetIcon(
        this.database,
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
        await readWebchatWidgetIcon(this.database, actorOf(request), id, 'STAFF'),
      ),
    );
  }
}

/** #1095 the chat settings every chat channel shares (the limit of chats per Agent) */
@Controller('api/v1/chat/settings')
export class ChatSettingsController {
  constructor(@Inject(WEBCHAT_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest) {
    return webchatMapped(null, () => readChatSettings(this.database, actorOf(request)));
  }

  @Put()
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  save(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return webchatMapped(null, () =>
      saveChatSettings(
        this.database,
        actorOf(request),
        body,
        request.correlationId ?? 'unavailable',
      ),
    );
  }
}
