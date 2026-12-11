/**
 * #1100 (ADR-039): REST of the Device Hub for Softphone control in the Workspace.
 *
 * - `GET    /api/v1/workspace/agent/voice-devices`          the Agent's devices and the active voice device
 * - `PUT    /api/v1/workspace/agent/voice-devices/active`   attach or switch (`{ deviceId, expectedDeviceId }`)
 * - `DELETE /api/v1/workspace/agent/voice-devices/active`   detach (`{ expectedDeviceId }`)
 * - `POST   /api/v1/workspace/agent/voice-devices/commands` accept | reject | hangup | mute | unmute, for the voice
 *   interaction `interactionId` or (#1112) the Phone call `phoneCallId` (mute | unmute | hangup only)
 * - `POST   /api/v1/workspace/agent/voice-devices/:deviceId/revoke`
 *
 * #1112 (role `phone.use`, no work session: a Phone call rings the user's Phone line, not a lease):
 * - `GET    /api/v1/phone/calls/:id/microphone`  `{ device: { deviceId, muted } | null }` the D-Phone in the call
 * - `POST   /api/v1/phone/calls/:id/microphone`  `{ commandId, muted }` mutes or unmutes that D-Phone
 *
 * The workspace routes need `x-work-session-lease-id` except the list and revoke; the Phone routes need none.
 * Off unless DEVICE_HUB=on (404). Errors use `{ code }`: 400 VALIDATION_FAILED, 403 PHONE_NOT_ENABLED,
 * 404 AGENT_NOT_FOUND/DEVICE_UNKNOWN/INTERACTION_NOT_FOUND/PHONE_CALL_NOT_FOUND, 409 others.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { DEVICE_COMMAND_ACTIONS, type DeviceCommandAction } from '@d-contact/device-protocol';
import { GatewayRoles, type AuthenticatedGatewayRequest } from './gateway-auth.js';
import { PHONE_ROLE } from './phone-api.js';
import { VOICE_DEVICE_HUB, type VoiceDeviceHub } from './voice-device-hub.js';
import { VoiceDeviceError, type VoiceDeviceStore } from './voice-device-store.js';

export const VOICE_DEVICE_STORE = Symbol('VOICE_DEVICE_STORE');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value))
    throw new BadRequestException({ code: 'VALIDATION_FAILED', field });
  return value.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : uuid(value, field);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BadRequestException({ code: 'VALIDATION_FAILED' });
  return value as Record<string, unknown>;
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof VoiceDeviceError)) throw error;
    const body = { code: error.code, ...(error.detail ?? {}) };
    if (error.code === 'VALIDATION_FAILED' || error.code === 'COMMAND_ID_REUSED')
      throw new BadRequestException(body);
    // a user whose tenant has no Phone learns nothing more, as on the other Phone routes
    if (error.code === 'PHONE_NOT_ENABLED') throw new ForbiddenException();
    if (
      error.code === 'AGENT_NOT_FOUND' ||
      error.code === 'DEVICE_UNKNOWN' ||
      error.code === 'INTERACTION_NOT_FOUND' ||
      error.code === 'PHONE_CALL_NOT_FOUND'
    )
      throw new NotFoundException(body);
    throw new ConflictException(body);
  }
}

@Controller('api/v1/workspace/agent/voice-devices')
export class VoiceDeviceController {
  constructor(
    @Optional() @Inject(VOICE_DEVICE_STORE) private readonly store?: VoiceDeviceStore,
    @Optional() @Inject(VOICE_DEVICE_HUB) private readonly hub?: VoiceDeviceHub,
  ) {}

  private enabled(): { store: VoiceDeviceStore; hub: VoiceDeviceHub } {
    if (!this.store || !this.hub) throw new NotFoundException();
    return { store: this.store, hub: this.hub };
  }

  private actor(request: AuthenticatedGatewayRequest) {
    if (!request.gatewayIdentity) throw new ForbiddenException();
    return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
  }

  @Get()
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async list(@Req() request: AuthenticatedGatewayRequest) {
    const { store, hub } = this.enabled();
    const result = await mapped(() => store.list(this.actor(request)));
    return { ...result, simulatorEnabled: hub.simulatorEnabled };
  }

  @Put('active')
  @HttpCode(200)
  @GatewayRoles('agent')
  async attach(
    @Req() request: AuthenticatedGatewayRequest,
    @Headers('x-work-session-lease-id') leaseHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const { store, hub } = this.enabled();
    const actor = this.actor(request);
    const input = record(body);
    const leaseId = uuid(leaseHeader, 'x-work-session-lease-id');
    const deviceId = uuid(input.deviceId, 'deviceId');
    const expectedDeviceId = optionalUuid(input.expectedDeviceId, 'expectedDeviceId');
    const result = await mapped(() =>
      store.attach(actor, {
        leaseId,
        deviceId,
        expectedDeviceId,
        correlationId: request.correlationId ?? leaseId,
      }),
    );
    await hub.attachmentChanged(actor, { ...result, leaseId, reason: 'switched' });
    return { attachedDeviceId: result.attachedDeviceId };
  }

  @Delete('active')
  @HttpCode(200)
  @GatewayRoles('agent')
  async detach(
    @Req() request: AuthenticatedGatewayRequest,
    @Headers('x-work-session-lease-id') leaseHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const { store, hub } = this.enabled();
    const actor = this.actor(request);
    const leaseId = uuid(leaseHeader, 'x-work-session-lease-id');
    const expectedDeviceId = uuid(record(body ?? {}).expectedDeviceId, 'expectedDeviceId');
    const result = await mapped(() =>
      store.attach(actor, {
        leaseId,
        deviceId: null,
        expectedDeviceId,
        correlationId: request.correlationId ?? leaseId,
      }),
    );
    await hub.attachmentChanged(actor, { ...result, leaseId, reason: 'released' });
    return { attachedDeviceId: null };
  }

  @Post('commands')
  @HttpCode(200)
  @GatewayRoles('agent')
  @Header('Cache-Control', 'no-store')
  async command(
    @Req() request: AuthenticatedGatewayRequest,
    @Headers('x-work-session-lease-id') leaseHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const { hub } = this.enabled();
    const input = record(body);
    const leaseId = uuid(leaseHeader, 'x-work-session-lease-id');
    if (!(DEVICE_COMMAND_ACTIONS as readonly unknown[]).includes(input.action))
      throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'action' });
    const phoneCall = input.phoneCallId !== undefined;
    if (phoneCall && input.interactionId !== undefined)
      throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'phoneCallId' });
    return mapped(() =>
      hub.command(this.actor(request), {
        leaseId,
        commandId: uuid(input.commandId, 'commandId'),
        action: input.action as DeviceCommandAction,
        interactionId: phoneCall
          ? uuid(input.phoneCallId, 'phoneCallId')
          : uuid(input.interactionId, 'interactionId'),
        correlationId: request.correlationId ?? leaseId,
        ...(phoneCall ? { phoneCall: true } : {}),
      }),
    );
  }

  @Post(':deviceId/revoke')
  @HttpCode(200)
  @GatewayRoles('agent')
  async revoke(@Req() request: AuthenticatedGatewayRequest, @Param('deviceId') param: string) {
    const { store, hub } = this.enabled();
    const actor = this.actor(request);
    const deviceId = uuid(param, 'deviceId');
    const result = await mapped(() =>
      store.revoke(actor, deviceId, request.correlationId ?? deviceId),
    );
    if (result.detachedLeaseId)
      await hub.attachmentChanged(actor, {
        attachedDeviceId: null,
        previousDeviceId: deviceId,
        leaseId: result.detachedLeaseId,
        reason: 'revoked',
      });
    await hub.revoked(actor, deviceId);
    return { revoked: true };
  }
}

/** #1112: the microphone of the D-Phone on the user's Phone call, without a work session */
@Controller('api/v1/phone/calls')
export class PhoneCallDeviceController {
  constructor(
    @Optional() @Inject(VOICE_DEVICE_STORE) private readonly store?: VoiceDeviceStore,
    @Optional() @Inject(VOICE_DEVICE_HUB) private readonly hub?: VoiceDeviceHub,
  ) {}

  private enabled(): { store: VoiceDeviceStore; hub: VoiceDeviceHub } {
    if (!this.store || !this.hub) throw new NotFoundException();
    return { store: this.store, hub: this.hub };
  }

  private actor(request: AuthenticatedGatewayRequest) {
    if (!request.gatewayIdentity) throw new ForbiddenException();
    return { tenantId: request.gatewayIdentity.tenantId, userId: request.gatewayIdentity.userId };
  }

  @Get(':id/microphone')
  @GatewayRoles(PHONE_ROLE)
  @Header('Cache-Control', 'no-store')
  async microphone(@Req() request: AuthenticatedGatewayRequest, @Param('id') param: string) {
    const { store } = this.enabled();
    const id = uuid(param, 'id');
    const device = await mapped(() => store.phoneCallDevice(this.actor(request), id));
    return { device };
  }

  @Post(':id/microphone')
  @HttpCode(200)
  @GatewayRoles(PHONE_ROLE)
  @Header('Cache-Control', 'no-store')
  async setMicrophone(
    @Req() request: AuthenticatedGatewayRequest,
    @Param('id') param: string,
    @Body() body: unknown,
  ) {
    const { hub } = this.enabled();
    const input = record(body);
    const phoneCallId = uuid(param, 'id');
    if (typeof input.muted !== 'boolean')
      throw new BadRequestException({ code: 'VALIDATION_FAILED', field: 'muted' });
    return mapped(() =>
      hub.command(this.actor(request), {
        leaseId: null,
        commandId: uuid(input.commandId, 'commandId'),
        action: input.muted ? 'mute' : 'unmute',
        interactionId: phoneCallId,
        correlationId: request.correlationId ?? phoneCallId,
        phoneCall: true,
      }),
    );
  }
}
