/**
 * #1194: trunks of each provider, numbers and per-tenant ceilings on the voice edge (ADR-038 §3)
 *
 * - read = `CONTROL_PLANE_READ` (operator + auditor); write = `PROVISIONING_MUTATE` (operator only)
 * - every write carries a reason; an update or a removal carries the revision the operator saw
 * - a write answers with the whole overview, so the console shows exactly what Kamailio will read next
 * - registered only when the Platform API has a voice edge connection (`PLATFORM_VOICE_EDGE_DATABASE_URL`)
 */
import { Body, Controller, Get, Inject, Param, Post, Put, Query, Req } from '@nestjs/common';
import {
  voiceEdgeNumberInput,
  voiceEdgeNumberKey,
  voiceEdgeRemoval,
  voiceEdgeTenantInput,
  voiceEdgeTrunkId,
  voiceEdgeTrunkInput,
  voiceEdgeUpdateRevision,
  normalizeVoiceEdgeNumber,
  type VoiceEdgeAdminService,
  type VoiceEdgeChangeView,
} from '@d-contact/platform-control';
import { PlatformProvisioningError } from '@d-contact/shared';
import { RequirePlatformCapability, type AuthenticatedPlatformRequest } from './platform-auth.js';

export const VOICE_EDGE_SERVICE = Symbol('VOICE_EDGE_SERVICE');

const ENTITIES: readonly VoiceEdgeChangeView['entity'][] = ['tenant_edge', 'trunk', 'number'];

function objectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PlatformProvisioningError('VALIDATION_FAILED', { body: 'INVALID' });
  }
  return body as Record<string, unknown>;
}

/** the audit actor: `username (subject)` so people can read it while the subject stays the stable key */
const subjectOf = (request: AuthenticatedPlatformRequest) => {
  const { subject, username } = request.platformIdentity!;
  return username ? `${username} (${subject})` : subject;
};

@Controller('api/v1/voice-edge')
export class VoiceEdgeController {
  constructor(@Inject(VOICE_EDGE_SERVICE) private readonly service: VoiceEdgeAdminService) {}

  @Get()
  @RequirePlatformCapability('CONTROL_PLANE_READ')
  async overview() {
    return this.service.overview();
  }

  @Get('changes')
  @RequirePlatformCapability('CONTROL_PLANE_READ')
  async changes(@Query('entity') entity?: string, @Query('key') key?: string) {
    if (!entity || !(ENTITIES as readonly string[]).includes(entity) || !key || key.length > 253)
      throw new PlatformProvisioningError('VALIDATION_FAILED', { entity: 'INVALID' });
    return { changes: await this.service.changes(entity as VoiceEdgeChangeView['entity'], key) };
  }

  /** puts a tenant on the edge (`expectedRevision` 0) or changes its ceiling */
  @Put('tenants/:tenantId')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async setTenant(
    @Param('tenantId') tenantId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatedPlatformRequest,
  ) {
    await this.service.setTenant(
      tenantId,
      voiceEdgeTenantInput(objectBody(body)),
      subjectOf(request),
    );
    return this.service.overview();
  }

  @Post('trunks')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async createTrunk(@Body() rawBody: unknown, @Req() request: AuthenticatedPlatformRequest) {
    const body = objectBody(rawBody);
    const id = voiceEdgeTrunkId(body.id);
    await this.service.createTrunk(id, voiceEdgeTrunkInput(body), subjectOf(request));
    return this.service.overview();
  }

  @Put('trunks/:trunkId')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async updateTrunk(
    @Param('trunkId') trunkId: string,
    @Body() rawBody: unknown,
    @Req() request: AuthenticatedPlatformRequest,
  ) {
    const body = objectBody(rawBody);
    const input = voiceEdgeTrunkInput(body);
    const revision = voiceEdgeUpdateRevision(body);
    await this.service.updateTrunk(voiceEdgeTrunkId(trunkId), input, revision, subjectOf(request));
    return this.service.overview();
  }

  @Post('trunks/:trunkId/remove')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async removeTrunk(
    @Param('trunkId') trunkId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatedPlatformRequest,
  ) {
    await this.service.deleteTrunk(
      voiceEdgeTrunkId(trunkId),
      voiceEdgeRemoval(objectBody(body)),
      subjectOf(request),
    );
    return this.service.overview();
  }

  @Post('numbers')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async createNumber(@Body() rawBody: unknown, @Req() request: AuthenticatedPlatformRequest) {
    const body = objectBody(rawBody);
    const e164 = normalizeVoiceEdgeNumber(body.e164);
    const errors: Record<string, string> = {};
    if (!e164) errors.e164 = 'INVALID';
    let input;
    try {
      input = voiceEdgeNumberInput(body);
    } catch (error) {
      if (error instanceof PlatformProvisioningError && error.fieldErrors)
        Object.assign(errors, error.fieldErrors);
      else throw error;
    }
    if (Object.keys(errors).length > 0 || !input || !e164)
      throw new PlatformProvisioningError('VALIDATION_FAILED', errors);
    await this.service.createNumber(e164, input, subjectOf(request));
    return this.service.overview();
  }

  @Put('numbers/:e164')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async updateNumber(
    @Param('e164') e164: string,
    @Body() rawBody: unknown,
    @Req() request: AuthenticatedPlatformRequest,
  ) {
    const body = objectBody(rawBody);
    const input = voiceEdgeNumberInput(body);
    const revision = voiceEdgeUpdateRevision(body);
    await this.service.updateNumber(voiceEdgeNumberKey(e164), input, revision, subjectOf(request));
    return this.service.overview();
  }

  @Post('numbers/:e164/remove')
  @RequirePlatformCapability('PROVISIONING_MUTATE')
  async removeNumber(
    @Param('e164') e164: string,
    @Body() body: unknown,
    @Req() request: AuthenticatedPlatformRequest,
  ) {
    await this.service.deleteNumber(
      voiceEdgeNumberKey(e164),
      voiceEdgeRemoval(objectBody(body)),
      subjectOf(request),
    );
    return this.service.overview();
  }
}
