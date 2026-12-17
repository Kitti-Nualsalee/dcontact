import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Put,
  Req,
} from '@nestjs/common';
import type { PrismaClient } from '@d-contact/db';
import {
  AgentPolicyError,
  readAgentPolicy,
  saveAgentPolicy,
  type AgentPolicyErrorCode,
} from './agent-policy.js';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const AGENT_POLICY_DATABASE = Symbol('AGENT_POLICY_DATABASE');

const STATUS: Record<AgentPolicyErrorCode, number> = {
  VALIDATION_FAILED: 400,
  FORBIDDEN: 403,
  REVISION_CONFLICT: 409,
};

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof AgentPolicyError)) throw error;
    throw new HttpException(
      { error: { code: error.code, ...(error.field ? { field: error.field } : {}) } },
      STATUS[error.code],
    );
  }
}

function actorOf(request: AuthenticatedGatewayRequest) {
  if (!request.gatewayIdentity) throw new ForbiddenException();
  return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
}

/** #1325 (AM4) the work rules of the tenant's Agents: the Admin edits, the Supervisor reads */
@Controller('api/v1/tenant/agent-policy')
export class AgentPolicyController {
  constructor(@Inject(AGENT_POLICY_DATABASE) private readonly database: PrismaClient) {}

  @Get()
  @GatewayRoles('admin', 'supervisor')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: AuthenticatedGatewayRequest) {
    return mapped(() => readAgentPolicy(this.database, actorOf(request)));
  }

  @Put()
  @GatewayRoles('admin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  save(@Req() request: AuthenticatedGatewayRequest, @Body() body: unknown) {
    return mapped(() =>
      saveAgentPolicy(
        this.database,
        actorOf(request),
        body,
        request.correlationId ?? 'unavailable',
      ),
    );
  }
}
