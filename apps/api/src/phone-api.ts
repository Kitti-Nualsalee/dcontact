/**
 * Phone (#1112, ADR-040): an employee dials a number directly, outside customer work.
 *
 * Step 1 only authorizes: the number is checked by Contact Governance (shape, country, hard restriction) and
 * an ALLOW decision is returned with its expiry. The voice command that uses the decision comes next.
 *
 * - role `phone.use` (not implied by `agent`) and the tenant entitlement `module_phone`
 * - the user sees why a call cannot go out, never which customer or which restriction matched
 * - rate limit per user, the raw number is never logged
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import {
  PhoneRequestConflictError,
  type PhoneAuthorization,
  type PhoneAuthorizationActor,
  type PhoneAuthorizationInput,
} from '@d-contact/contact-governance';
import { withTenantDatabaseTransaction, type Prisma, type PrismaClient } from '@d-contact/db';
import { OUTBOUND_EXTERNAL_NUMBER } from '@d-contact/shared';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';

export const PHONE_DATABASE = Symbol('PHONE_DATABASE');
export const PHONE_AUTHORIZER = Symbol('PHONE_AUTHORIZER');
export const PHONE_ROLE = 'phone.use';

export interface PhoneAuthorizer {
  authorize(
    actor: PhoneAuthorizationActor,
    input: PhoneAuthorizationInput,
  ): Promise<PhoneAuthorization>;
}

/** what the user may see; internal reason codes stay in the decision log */
export type PhoneBlockReason =
  'INVALID_NUMBER' | 'DESTINATION_NOT_ALLOWED' | 'DESTINATION_RESTRICTED' | 'PHONE_NOT_AVAILABLE';

export type PhoneCallResponse =
  | { status: 'authorized'; decisionId: string; expiresAt: string }
  | { status: 'blocked'; reason: PhoneBlockReason };

export function phoneBlockReason(reasonCode: string): PhoneBlockReason {
  switch (reasonCode) {
    case 'INVALID_NUMBER':
      return 'INVALID_NUMBER';
    case 'COUNTRY_NOT_ALLOWED':
    case 'BLOCKED_NETWORK':
      return 'DESTINATION_NOT_ALLOWED';
    case 'OUTBOUND_VOICE_NOT_ENABLED':
      return 'PHONE_NOT_AVAILABLE';
    default:
      return 'DESTINATION_RESTRICTED';
  }
}

/** keep the digits and a leading `+`; spaces, dashes, dots and brackets are separators */
export function normalizePhoneInput(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 32) return null;
  const trimmed = value.trim();
  if (!/^\+?[0-9 ().-]+$/.test(trimmed)) return null;
  const number = (trimmed.startsWith('+') ? '+' : '') + trimmed.replace(/[^0-9]/g, '');
  return OUTBOUND_EXTERNAL_NUMBER.test(number) ? number : null;
}

export function phoneEnabled(
  entitlements: Prisma.JsonValue | Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!entitlements || typeof entitlements !== 'object' || Array.isArray(entitlements))
    return false;
  return entitlements.module_phone === true;
}

const CLIENT_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

@Controller('api/v1/phone')
export class PhoneController {
  private readonly recent = new Map<string, number[]>();
  /** per user; tests may replace the clock */
  rate = { limit: 10, windowMs: 60_000 };
  now: () => number = Date.now;

  constructor(
    @Inject(PHONE_DATABASE) private readonly database: PrismaClient,
    @Inject(PHONE_AUTHORIZER) private readonly authorizer: PhoneAuthorizer,
  ) {}

  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @GatewayRoles(PHONE_ROLE)
  @Post('calls')
  async call(
    @Req() request: AuthenticatedGatewayRequest,
    @Body() body: { number?: unknown; clientRequestId?: unknown },
  ): Promise<PhoneCallResponse> {
    const identity = request.gatewayIdentity;
    if (!identity) throw new ForbiddenException();
    const clientRequestId = body?.clientRequestId;
    if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID.test(clientRequestId))
      throw new BadRequestException();
    const { tenantId, userId } = identity;
    const allowed = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      const binding = await tx.tenantPlanBinding.findUnique({
        where: { tenantId },
        select: { entitlements: true },
      });
      if (!phoneEnabled(binding?.entitlements)) return false;
      return Boolean(
        await tx.user.findFirst({
          where: { tenantId, id: userId, isActive: true },
          select: { id: true },
        }),
      );
    });
    if (!allowed) throw new ForbiddenException();
    // after the access check, so a user without Phone learns nothing; not a decision, so not logged
    const number = normalizePhoneInput(body?.number);
    if (!number) return { status: 'blocked', reason: 'INVALID_NUMBER' };
    if (!this.take(`${tenantId}:${userId}`))
      throw new HttpException('RATE_LIMITED', HttpStatus.TOO_MANY_REQUESTS);

    let decision: PhoneAuthorization;
    try {
      decision = await this.authorizer.authorize({ tenantId, userId }, { number, clientRequestId });
    } catch (error) {
      if (error instanceof PhoneRequestConflictError) throw new ConflictException();
      throw error;
    }
    return decision.decision === 'ALLOW'
      ? {
          status: 'authorized',
          decisionId: decision.decisionId,
          expiresAt: decision.expiresAt.toISOString(),
        }
      : { status: 'blocked', reason: phoneBlockReason(decision.reasonCode) };
  }

  private take(key: string): boolean {
    const now = this.now();
    const recent = (this.recent.get(key) ?? []).filter((at) => now - at < this.rate.windowMs);
    if (recent.length >= this.rate.limit) {
      this.recent.set(key, recent);
      return false;
    }
    recent.push(now);
    this.recent.set(key, recent);
    return true;
  }
}
