/** #1248: voice prompt files for the Console. The service checks the role in the database on every call. */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  PayloadTooLargeException,
  Post,
  Query,
  Req,
  StreamableFile,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { FlowActor } from './flow-authoring.js';
import { flowMapped } from './flow-errors.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { PROMPT_LIMITS } from './prompt-audio.js';
import { VoicePrompts } from './voice-prompts.js';

export const VOICE_PROMPTS = Symbol('VOICE_PROMPTS');

function actorOf(request: AuthenticatedGatewayRequest): FlowActor {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

async function readUpload(request: AuthenticatedGatewayRequest): Promise<Buffer> {
  if (request.headers['content-type'] !== 'audio/wav') throw new UnsupportedMediaTypeException();
  const tooLarge = () => {
    request.resume();
    return new PayloadTooLargeException();
  };
  if (Number(request.headers['content-length']) > PROMPT_LIMITS.uploadBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    length += bytes.length;
    if (length > PROMPT_LIMITS.uploadBytes) throw tooLarge();
    chunks.push(bytes);
  }
  if (!length) throw new BadRequestException();
  return Buffer.concat(chunks, length);
}

@Controller('api/v1/voice-prompts')
@GatewayRoles('admin', 'supervisor')
export class VoicePromptsController {
  constructor(@Inject(VOICE_PROMPTS) private readonly prompts: VoicePrompts) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedGatewayRequest) {
    return flowMapped(() => this.prompts.list(actorOf(request)));
  }

  @Post()
  @GatewayRoles('admin')
  async upload(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('name') name: unknown,
    @Query('language') language: unknown,
  ) {
    const actor = actorOf(request);
    const file = await readUpload(request);
    return flowMapped(() => this.prompts.upload(actor, { name, language }, file));
  }

  @Get(':id/content')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async content(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    const bytes = await flowMapped(() => this.prompts.content(actorOf(request), id));
    return new StreamableFile(bytes, {
      type: 'audio/wav',
      disposition: 'attachment',
      length: bytes.byteLength,
    });
  }

  @Patch(':id')
  @GatewayRoles('admin')
  rename(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return flowMapped(() => this.prompts.rename(actorOf(request), id, body));
  }

  @Delete(':id')
  @GatewayRoles('admin')
  @HttpCode(200)
  remove(@Req() request: AuthenticatedGatewayRequest, @Param('id') id: string) {
    return flowMapped(() => this.prompts.remove(actorOf(request), id));
  }
}
