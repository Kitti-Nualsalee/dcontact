import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import {
  CrmUrlError,
  CrmUrlRenderService,
  readCrmUrl,
  saveCrmUrl,
  type CrmUrlErrorCode,
} from './crm-url.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const CRM_URL_DATABASE = Symbol('CRM_URL_DATABASE');
export const CRM_URL_RENDER_SERVICE = Symbol('CRM_URL_RENDER_SERVICE');

const STATUS: Record<CrmUrlErrorCode, number> = {
  VALIDATION_FAILED: 400,
  FORBIDDEN: 403,
  REVISION_CONFLICT: 409,
  NOT_FOUND: 404,
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof CrmUrlError)) throw error;
    throw new HttpException(
      {
        error: {
          code: error.code,
          ...(error.field ? { field: error.field } : {}),
          ...(error.reason ? { reason: error.reason } : {}),
        },
      },
      STATUS[error.code],
    );
  }
}

function actorOf(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

/** #1340 (B1) the CRM URL template of the tenant: Admin only */
@Controller('api/v1/tenant/crm-url')
export class CrmUrlController {
  constructor(@Inject(CRM_URL_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest) {
    return mapped(() => readCrmUrl(this.database, actorOf(request)));
  }

  @Put()
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  save(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return mapped(() =>
      saveCrmUrl(this.database, actorOf(request), body, request.correlationId ?? 'unavailable'),
    );
  }
}

/** #1340 (B1) the CRM URL of one call of the signed-in Agent, for D-Phone desktop to open */
@Controller('api/v1/workspace/agent/crm-screen-pop')
export class CrmScreenPopController {
  constructor(@Inject(CRM_URL_RENDER_SERVICE) private readonly service: CrmUrlRenderService) {}

  @Post()
  @HttpCode(200)
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async render(
    @Req() request: AuthenticatedGatewayRequest,
    @Body() body: { interactionId?: unknown; moment?: unknown } | undefined,
  ) {
    const actor = actorOf(request);
    const interactionId = body?.interactionId;
    const moment = body?.moment;
    if (typeof interactionId !== 'string' || !UUID.test(interactionId)) {
      throw new HttpException(
        { error: { code: 'VALIDATION_FAILED', field: 'interactionId' } },
        STATUS.VALIDATION_FAILED,
      );
    }
    if (moment !== 'RINGING' && moment !== 'ANSWERED') {
      throw new HttpException(
        { error: { code: 'VALIDATION_FAILED', field: 'moment' } },
        STATUS.VALIDATION_FAILED,
      );
    }
    try {
      return await this.service.render(actor, { interactionId, moment });
    } catch (error) {
      if (error instanceof CrmUrlError && error.code === 'NOT_FOUND')
        throw new HttpException({ error: { code: 'NOT_FOUND' } }, STATUS.NOT_FOUND);
      throw error;
    }
  }
}
