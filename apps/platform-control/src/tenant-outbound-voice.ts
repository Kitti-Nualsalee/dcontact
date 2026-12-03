/**
 * #1129: outside-number dialing per tenant, set by a platform operator (ADR-038: the platform allocates numbers)
 * — `database` = Prisma with role `dcontact_platform`.
 *
 * - on/off, the caller ID the customer sees and the countries the tenant may dial (a Thai national number is 66)
 * - every save needs a reason and the revision the operator saw; the database writes one audit row per revision
 * - the table is under tenant_isolation, so the tenant context is set before reading or writing, as for UI flags
 * - the caller ID must be one of the tenant's numbers on the voice edge: Kamailio refuses any other (the Platform
 *   API cannot read the voice edge database)
 */
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import {
  DEFAULT_OUTBOUND_COUNTRY_CODES,
  isAllowableCountryCode,
  isOutboundCallerId,
  MAX_OUTBOUND_COUNTRY_CODES,
  PlatformProvisioningError,
} from '@d-contact/shared';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISTORY_LIMIT = 20;

interface TenantIdentity {
  id: string;
  name: string;
  slug: string;
  sipDomain: string;
  lifecycleStatus: string;
}

export interface TenantOutboundVoiceRevision {
  revision: number;
  enabled: boolean;
  callerId: string | null;
  allowedCountryCodes: string[];
  actorSubject: string;
  reason: string;
  occurredAt: string;
}

export interface TenantOutboundVoiceView {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  /** the tenant's SIP domain: Kamailio knows the tenant's numbers by it */
  sipDomain: string;
  enabled: boolean;
  callerId: string | null;
  allowedCountryCodes: string[];
  /** 0 = never set (internal numbers only) */
  revision: number;
  updatedBy: string | null;
  updatedAt: string | null;
  reason: string | null;
  /** newest first */
  history: TenantOutboundVoiceRevision[];
}

export interface TenantOutboundVoiceInput {
  enabled: boolean;
  callerId: string | null;
  allowedCountryCodes: string[];
  reason: string;
  expectedRevision: number;
}

/** checks a body from the Platform API; field errors use the codes the console shows */
export function tenantOutboundVoiceInput(body: Record<string, unknown>): TenantOutboundVoiceInput {
  const errors: Record<string, string> = {};
  const enabled = body.enabled;
  if (typeof enabled !== 'boolean') errors.enabled = 'REQUIRED';
  const rawCaller = body.callerId;
  let callerId: string | null = null;
  if (rawCaller !== null && rawCaller !== undefined && rawCaller !== '') {
    if (typeof rawCaller !== 'string' || !isOutboundCallerId(rawCaller.replace(/[\s-]/g, '')))
      errors.callerId = 'INVALID';
    else callerId = rawCaller.replace(/[\s-]/g, '');
  }
  if (enabled === true && callerId === null && !errors.callerId) errors.callerId = 'REQUIRED';
  const rawCodes = body.allowedCountryCodes;
  let allowedCountryCodes: string[] = [];
  if (
    !Array.isArray(rawCodes) ||
    rawCodes.length === 0 ||
    rawCodes.length > MAX_OUTBOUND_COUNTRY_CODES ||
    !rawCodes.every((code) => typeof code === 'string' && isAllowableCountryCode(code.trim()))
  )
    errors.allowedCountryCodes = 'INVALID';
  else allowedCountryCodes = [...new Set(rawCodes.map((code: string) => code.trim()))];
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) errors.reason = 'REQUIRED';
  const expectedRevision = body.expectedRevision;
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  )
    errors.expectedRevision = 'REQUIRED';
  if (Object.keys(errors).length > 0)
    throw new PlatformProvisioningError('VALIDATION_FAILED', errors);
  return {
    enabled: enabled as boolean,
    callerId,
    allowedCountryCodes,
    reason,
    expectedRevision: expectedRevision as number,
  };
}

export class TenantOutboundVoiceSettingsService {
  constructor(private readonly database: PrismaClient) {}

  private async requireTenant(tenantId: string): Promise<TenantIdentity> {
    if (!uuid.test(tenantId)) throw new PlatformProvisioningError('NOT_FOUND');
    const tenant = await this.database.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, slug: true, sipDomain: true, lifecycleStatus: true },
    });
    if (!tenant) throw new PlatformProvisioningError('NOT_FOUND');
    return tenant;
  }

  async read(tenantId: string): Promise<TenantOutboundVoiceView> {
    const tenant = await this.requireTenant(tenantId);
    return withTenantDatabaseTransaction(this.database, tenantId, (tx) => this.view(tx, tenant));
  }

  async update(
    tenantId: string,
    input: TenantOutboundVoiceInput,
    actorSubject: string,
  ): Promise<TenantOutboundVoiceView> {
    const tenant = await this.requireTenant(tenantId);
    // only a working tenant is changed; the console offers the page for ACTIVE tenants only
    if (tenant.lifecycleStatus !== 'ACTIVE')
      throw new PlatformProvisioningError('INVALID_STATE_TRANSITION');
    const fields = {
      enabled: input.enabled,
      callerId: input.callerId,
      allowedCountryCodes: input.allowedCountryCodes,
      reason: input.reason,
      updatedBySubject: actorSubject,
      updatedAt: new Date(),
    };
    try {
      return await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
        if (input.expectedRevision === 0) {
          await tx.tenantOutboundVoiceSettings.create({
            data: { tenantId, revision: 1, ...fields },
          });
        } else {
          const updated = await tx.tenantOutboundVoiceSettings.updateMany({
            where: { tenantId, revision: input.expectedRevision },
            data: { ...fields, revision: input.expectedRevision + 1 },
          });
          if (updated.count !== 1) throw new PlatformProvisioningError('REVISION_CONFLICT');
        }
        return this.view(tx, tenant);
      });
    } catch (error) {
      // a concurrent first save created the row: the operator must look at it first
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new PlatformProvisioningError('REVISION_CONFLICT');
      throw error;
    }
  }

  private async view(
    tx: Prisma.TransactionClient,
    tenant: TenantIdentity,
  ): Promise<TenantOutboundVoiceView> {
    const tenantId = tenant.id;
    const [row, history] = await Promise.all([
      tx.tenantOutboundVoiceSettings.findUnique({ where: { tenantId } }),
      tx.tenantOutboundVoiceSettingAuditEvent.findMany({
        where: { tenantId },
        orderBy: { revision: 'desc' },
        take: HISTORY_LIMIT,
      }),
    ]);
    return {
      tenantId,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      sipDomain: tenant.sipDomain,
      enabled: row?.enabled ?? false,
      callerId: row?.callerId ?? null,
      allowedCountryCodes: row?.allowedCountryCodes ?? [...DEFAULT_OUTBOUND_COUNTRY_CODES],
      revision: row?.revision ?? 0,
      updatedBy: row?.updatedBySubject ?? null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
      reason: row?.reason ?? null,
      history: history.map((event) => ({
        revision: event.revision,
        enabled: event.enabled,
        callerId: event.callerId,
        allowedCountryCodes: event.allowedCountryCodes,
        actorSubject: event.actorSubject,
        reason: event.reason,
        occurredAt: event.occurredAt.toISOString(),
      })),
    };
  }
}
