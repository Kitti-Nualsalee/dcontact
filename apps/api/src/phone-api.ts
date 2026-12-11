/**
 * Phone (#1112, ADR-040): an employee dials a number directly, outside customer work.
 *
 * The number is checked by Contact Governance (shape, country, hard restriction); an ALLOW decision becomes one
 * `phone_calls` row that Telephony claims once, rings the user's device and bridges to the number.
 *
 * - role `phone.use` (not implied by `agent`) and the tenant entitlement `module_phone`
 * - the user sees why a call cannot go out, never which customer or which restriction matched
 * - rate limit per user, the raw number is never logged
 *
 * Step 2: the user's Phone history (180 days, own calls only), the state of one call, and hang up.
 *
 * - `POST /api/v1/phone/calls`             `{ number, clientRequestId }` -> dialing | failed | blocked
 * - `GET  /api/v1/phone/calls?before=&limit=` newest first, `next` is the cursor of the following page
 * - `GET  /api/v1/phone/calls/:id`         one call, for the screen of the current call
 * - `POST /api/v1/phone/calls/:id/hangup`  cancels a call not yet dialled, or asks Telephony to end it
 *
 * Step 3: calls to the user's Phone number are in the same history (`direction: inbound`), and
 * - `GET  /api/v1/phone/calls/current`     the user's call not yet over, dialled or incoming, or null
 * - customer work has the voice first: a user ready for, offered, on or wrapping up customer work, or already on a
 *   Phone call, cannot dial (`PHONE_BUSY`), under the same per-user lock Telephony takes for incoming calls
 */
import { randomUUID } from 'node:crypto';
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
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  PhoneRequestConflictError,
  type PhoneAuthorization,
  type PhoneAuthorizationActor,
  type PhoneAuthorizationInput,
} from '@d-contact/contact-governance';
import {
  Prisma,
  lockPhoneVoiceState,
  phoneVoiceBusy,
  withTenantDatabaseTransaction,
  type PrismaClient,
} from '@d-contact/db';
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
  | 'INVALID_NUMBER'
  | 'DESTINATION_NOT_ALLOWED'
  | 'DESTINATION_RESTRICTED'
  | 'PHONE_NOT_AVAILABLE'
  /** the user has no SIP extension, so no device can ring */
  | 'PHONE_DEVICE_NOT_AVAILABLE'
  /** customer work or another Phone call holds the user's voice (owner decision 3) */
  | 'PHONE_BUSY';

/** `dialing`: Telephony will ring the user's device, then the number; a resent request returns the same call */
export type PhoneCallResponse =
  | { status: 'dialing' | 'failed'; callId: string }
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** history is kept 180 days (ADR-040, owner decision 3); Telephony deletes older rows */
export const PHONE_HISTORY_DAYS = 180;
const DAY_MS = 86_400_000;

/**
 * What the user sees of a call:
 * - `device_ringing` the user's phone rings first; `ringing` it answered and the number rings; `active` on the line
 * - `completed` it was answered; `not_answered`, `busy`, `cancelled` (the user stopped it before the number answered)
 *   and `failed` (the call could not go out) were not
 * - inbound: `incoming` the user's phone rings; `active`; `completed`; `declined` by the user; `missed` otherwise
 */
export type PhoneCallState =
  | 'device_ringing'
  | 'ringing'
  | 'active'
  | 'completed'
  | 'not_answered'
  | 'busy'
  | 'cancelled'
  | 'failed'
  | 'incoming'
  | 'declined'
  | 'missed';

export interface PhoneCallView {
  callId: string;
  direction: 'outbound' | 'inbound';
  /** E.164 of the other party; null when the caller withheld it */
  number: string | null;
  state: PhoneCallState;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  /** talk time, once an answered call ended */
  durationSeconds: number | null;
}

const VIEW_SELECT = {
  id: true,
  direction: true,
  destination: true,
  status: true,
  failureReason: true,
  deviceAnsweredAt: true,
  answeredAt: true,
  endedAt: true,
  hangupCause: true,
  endedBy: true,
  createdAt: true,
} satisfies Prisma.PhoneCallSelect;
type PhoneCallRow = Prisma.PhoneCallGetPayload<{ select: typeof VIEW_SELECT }>;

export function phoneCallState(
  row: Omit<PhoneCallRow, 'id' | 'destination' | 'createdAt'>,
): PhoneCallState {
  if (row.direction === 'INBOUND')
    switch (row.status) {
      case 'DIALING':
        return row.deviceAnsweredAt ? 'active' : 'incoming';
      case 'ANSWERED':
        return 'active';
      case 'ENDED':
        if (row.answeredAt) return 'completed';
        return row.endedBy === 'USER' ? 'declined' : 'missed';
      default:
        return 'missed';
    }
  switch (row.status) {
    case 'PENDING':
      return 'device_ringing';
    case 'DIALING':
      return row.deviceAnsweredAt ? 'ringing' : 'device_ringing';
    case 'ANSWERED':
      return 'active';
    case 'ENDED':
      if (row.answeredAt) return 'completed';
      if (row.endedBy === 'USER') return 'cancelled';
      if (row.hangupCause === 'USER_BUSY') return 'busy';
      if (row.endedBy === 'REMOTE') return 'not_answered';
      return 'failed';
    default:
      return row.failureReason === 'CANCELLED' ? 'cancelled' : 'failed';
  }
}

export function phoneCallView(row: PhoneCallRow): PhoneCallView {
  return {
    callId: row.id,
    direction: row.direction === 'INBOUND' ? 'inbound' : 'outbound',
    number: row.destination,
    state: phoneCallState(row),
    startedAt: row.createdAt.toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    durationSeconds:
      row.answeredAt && row.endedAt
        ? Math.max(0, Math.round((row.endedAt.getTime() - row.answeredAt.getTime()) / 1000))
        : null,
  };
}

/** `<createdAt ISO>_<id>` of the last row of a page */
function parseCursor(value: unknown): { createdAt: Date; id: string } | null | undefined {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 80) return undefined;
  const [at, id] = value.split('_');
  const createdAt = new Date(at ?? '');
  if (Number.isNaN(createdAt.getTime()) || !id || !UUID.test(id)) return undefined;
  return { createdAt, id };
}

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
    const clientRequestId = body?.clientRequestId;
    if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID.test(clientRequestId))
      throw new BadRequestException();
    const { tenantId, userId, user } = await this.access(request);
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
    if (decision.decision !== 'ALLOW' || !decision.destination)
      return { status: 'blocked', reason: phoneBlockReason(decision.reasonCode) };
    // the extension names the user's devices: the lease identity `user/<extension>` and, since #1112 step 3, the
    // Phone line devices `user/phone-<extension>` (phone-line-credentials.ts), so it is needed for every role
    if (!user.extension || !/^[0-9]{4,6}$/.test(user.extension))
      return { status: 'blocked', reason: 'PHONE_DEVICE_NOT_AVAILABLE' };
    return this.placeCall(tenantId, userId, clientRequestId, decision, user.extension);
  }

  @Header('Cache-Control', 'no-store')
  @GatewayRoles(PHONE_ROLE)
  @Get('calls')
  async history(
    @Req() request: AuthenticatedGatewayRequest,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ): Promise<{ calls: PhoneCallView[]; next: string | null }> {
    const cursor = parseCursor(before);
    const size = limit === undefined ? 30 : Number(limit);
    if (cursor === undefined || !Number.isInteger(size) || size < 1 || size > 50)
      throw new BadRequestException();
    const { tenantId, userId } = await this.access(request);
    const since = new Date(this.now() - PHONE_HISTORY_DAYS * DAY_MS);
    const rows = await withTenantDatabaseTransaction(this.database, tenantId, (tx) =>
      tx.phoneCall.findMany({
        where: {
          tenantId,
          userId,
          createdAt: { gte: since },
          ...(cursor
            ? {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: size + 1,
        select: VIEW_SELECT,
      }),
    );
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return {
      calls: page.map(phoneCallView),
      next: rows.length > size && last ? `${last.createdAt.toISOString()}_${last.id}` : null,
    };
  }

  /** the user's call not yet over, so the Phone screen shows an incoming call; null when there is none */
  @Header('Cache-Control', 'no-store')
  @GatewayRoles(PHONE_ROLE)
  @Get('calls/current')
  async current(
    @Req() request: AuthenticatedGatewayRequest,
  ): Promise<{ call: PhoneCallView | null }> {
    const { tenantId, userId } = await this.access(request);
    const row = await withTenantDatabaseTransaction(this.database, tenantId, (tx) =>
      tx.phoneCall.findFirst({
        where: { tenantId, userId, status: { in: ['PENDING', 'DIALING', 'ANSWERED'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: VIEW_SELECT,
      }),
    );
    return { call: row ? phoneCallView(row) : null };
  }

  @Header('Cache-Control', 'no-store')
  @GatewayRoles(PHONE_ROLE)
  @Get('calls/:id')
  async one(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
  ): Promise<PhoneCallView> {
    if (!UUID.test(id)) throw new NotFoundException();
    const { tenantId, userId } = await this.access(request);
    const row = await withTenantDatabaseTransaction(this.database, tenantId, (tx) =>
      tx.phoneCall.findFirst({ where: { tenantId, userId, id }, select: VIEW_SELECT }),
    );
    if (!row) throw new NotFoundException();
    return phoneCallView(row);
  }

  /** ends the user's call; a call already over is returned as it is */
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @GatewayRoles(PHONE_ROLE)
  @Post('calls/:id/hangup')
  async hangup(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') id: string,
  ): Promise<PhoneCallView> {
    if (!UUID.test(id)) throw new NotFoundException();
    const { tenantId, userId } = await this.access(request);
    const row = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      // not yet claimed by Telephony: it will never be dialled
      await tx.$executeRaw`
        UPDATE phone_calls SET status = 'FAILED', failure_reason = 'CANCELLED', dispatched_at = clock_timestamp()
        WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid AND user_id = ${userId}::uuid
          AND status = 'PENDING'`;
      // dialled: the node that dialled it kills its legs, and their events end it
      await tx.$executeRaw`
        UPDATE phone_calls SET hangup_requested_at = coalesce(hangup_requested_at, clock_timestamp())
        WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid AND user_id = ${userId}::uuid
          AND status IN ('DIALING', 'ANSWERED')`;
      return tx.phoneCall.findFirst({ where: { tenantId, userId, id }, select: VIEW_SELECT });
    });
    if (!row) throw new NotFoundException();
    return phoneCallView(row);
  }

  /** the user, when the tenant has Phone; otherwise 403 so a user without Phone learns nothing */
  private async access(request: AuthenticatedGatewayRequest) {
    const identity = request.gatewayIdentity;
    if (!identity) throw new ForbiddenException();
    const { tenantId, userId } = identity;
    const user = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      const binding = await tx.tenantPlanBinding.findUnique({
        where: { tenantId },
        select: { entitlements: true },
      });
      if (!phoneEnabled(binding?.entitlements)) return null;
      return tx.user.findFirst({
        where: { tenantId, id: userId, isActive: true },
        select: { extension: true, role: true },
      });
    });
    if (!user) throw new ForbiddenException();
    return { tenantId, userId, user };
  }

  /**
   * One row per decision: Telephony claims it once (ADR-040 section 4). A resent request, or a race with
   * one, finds the row of its decision instead of placing a second call
   */
  private async placeCall(
    tenantId: string,
    userId: string,
    clientRequestId: string,
    decision: PhoneAuthorization,
    extension: string,
  ): Promise<PhoneCallResponse> {
    const existing = () =>
      withTenantDatabaseTransaction(this.database, tenantId, (tx) =>
        tx.phoneCall.findFirst({
          where: { tenantId, decisionId: decision.decisionId, userId },
          select: { id: true, status: true },
        }),
      );
    const found = await existing();
    if (found) return response(found);
    try {
      const created = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
        // the same lock Telephony takes before ringing the user for an incoming call
        const voice = await lockPhoneVoiceState(tx, tenantId, userId);
        // a resent request that raced the first one finds that call, not a busy line
        const mine = await tx.phoneCall.findFirst({
          where: { tenantId, decisionId: decision.decisionId, userId },
          select: { id: true, status: true },
        });
        if (mine) return mine;
        if (phoneVoiceBusy(voice)) return null;
        return tx.phoneCall.create({
          data: {
            tenantId,
            id: randomUUID(),
            userId,
            clientRequestId,
            decisionId: decision.decisionId,
            destination: decision.destination!,
            extension,
            deviceLegUuid: randomUUID(),
            remoteLegUuid: randomUUID(),
            expiresAt: decision.expiresAt,
          },
          select: { id: true, status: true },
        });
      });
      if (!created) return { status: 'blocked', reason: 'PHONE_BUSY' };
      return response(created);
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
        throw error;
      const raced = await existing();
      if (!raced) throw new ConflictException();
      return response(raced);
    }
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

function response(row: { id: string; status: string }): PhoneCallResponse {
  return { status: row.status === 'FAILED' ? 'failed' : 'dialing', callId: row.id };
}
