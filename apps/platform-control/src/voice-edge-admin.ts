/**
 * #1194: trunks of each provider, the numbers bound to them and the per-tenant ceiling on the voice edge database
 * that Kamailio reads (ADR-038 §3: managed through the Platform Console)
 *
 * - `edge` = a client on the voice edge database with role `voice_edge_platform` (raw SQL only: the Prisma schema
 *   describes the application database); `tenants` = the control plane database, to map a tenant to its SIP domain
 * - every write needs a reason; an update or a delete also needs the revision the operator saw
 * - the actor and the reason go into transaction settings that the audit trigger writes to `edge_change`
 * - Kamailio reads every call without a cache, so a saved change applies to the next call
 */
import { Prisma, type PrismaClient } from '@d-contact/db';
import { PlatformProvisioningError } from '@d-contact/shared';

const RECENT_CHANGES = 30;
const ENTITY_CHANGES = 20;

export const VOICE_EDGE_TRANSPORTS = ['udp', 'tcp'] as const;
export type VoiceEdgeTransport = (typeof VOICE_EDGE_TRANSPORTS)[number];

/** what FreeSWITCH does with the internal number Kamailio puts in place of the DID (infra/freeswitch pstn.xml) */
export type VoiceEdgeRouteKind = 'DIRECT_QUEUE' | 'IVR' | 'MANAGED_QUEUE' | 'PHONE';

export function voiceEdgeRouteKind(routeTo: string): VoiceEdgeRouteKind | null {
  if (routeTo === '2000') return 'DIRECT_QUEUE';
  if (routeTo === '2001') return 'IVR';
  if (/^200[2-9]$/.test(routeTo)) return 'MANAGED_QUEUE';
  if (/^3[0-9]{3}$/.test(routeTo)) return 'PHONE';
  return null;
}

export interface VoiceEdgeTenantRef {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
}

export interface VoiceEdgeTenantView {
  sipDomain: string;
  /** null = a SIP domain on the edge that no tenant of the application has (left over or typed by SQL) */
  tenant: VoiceEdgeTenantRef | null;
  maxChannels: number;
  enabled: boolean;
  revision: number;
  updatedAt: string;
  numberCount: number;
}

export interface VoiceEdgeTrunkView {
  id: string;
  name: string;
  provider: string;
  /** null = our shared trunk that several tenants use */
  sipDomain: string | null;
  tenant: VoiceEdgeTenantRef | null;
  sourceIp: string;
  host: string;
  port: number;
  transport: VoiceEdgeTransport;
  enabled: boolean;
  revision: number;
  updatedAt: string;
  numberCount: number;
}

export interface VoiceEdgeNumberView {
  e164: string;
  sipDomain: string;
  tenant: VoiceEdgeTenantRef | null;
  trunkId: string;
  routeTo: string;
  routeKind: VoiceEdgeRouteKind | null;
  enabled: boolean;
  revision: number;
  updatedAt: string;
}

export interface VoiceEdgeChangeView {
  id: string;
  entity: 'tenant_edge' | 'trunk' | 'number';
  entityKey: string;
  action: 'create' | 'update' | 'delete';
  actor: string;
  reason: string;
  /** the columns whose value changed (all columns for a create or a delete) */
  changedFields: string[];
  occurredAt: string;
}

export interface VoiceEdgeOverview {
  tenants: VoiceEdgeTenantView[];
  trunks: VoiceEdgeTrunkView[];
  numbers: VoiceEdgeNumberView[];
  /** tenants of the application that are ACTIVE and not on the edge yet: candidates for "add tenant" */
  availableTenants: (VoiceEdgeTenantRef & { sipDomain: string })[];
  recentChanges: VoiceEdgeChangeView[];
}

export interface VoiceEdgeTenantInput {
  maxChannels: number;
  enabled: boolean;
  reason: string;
  /** 0 = the tenant is not on the edge yet */
  expectedRevision: number;
}

export interface VoiceEdgeTrunkInput {
  name: string;
  provider: string;
  /** null = shared trunk */
  tenantId: string | null;
  sourceIp: string;
  host: string;
  port: number;
  transport: VoiceEdgeTransport;
  enabled: boolean;
  reason: string;
}

export interface VoiceEdgeNumberInput {
  tenantId: string;
  trunkId: string;
  routeTo: string;
  enabled: boolean;
  reason: string;
}

export interface VoiceEdgeRemoval {
  reason: string;
  expectedRevision: number;
}

// ── input checks (field error codes are the ones the console shows) ────────────────────────────────

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const trunkIdPattern = /^[a-z0-9-]{1,64}$/;
const hostPattern = /^[A-Za-z0-9.:-]{1,253}$/;
const e164Pattern = /^\+?[0-9]{3,20}$/;
const ipv4 =
  /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;
// IPv6 is left to PostgreSQL's inet parser; this only keeps the value to the characters an address can have
const ipv6Shape = /^[0-9A-Fa-f:.]{2,45}$/;

const fail = (errors: Record<string, string>) => {
  if (Object.keys(errors).length > 0)
    throw new PlatformProvisioningError('VALIDATION_FAILED', errors);
};

function reasonOf(body: Record<string, unknown>, errors: Record<string, string>): string {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) errors.reason = 'REQUIRED';
  return reason;
}

function revisionOf(
  body: Record<string, unknown>,
  errors: Record<string, string>,
  minimum: 0 | 1,
): number {
  const value = body.expectedRevision;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    errors.expectedRevision = 'REQUIRED';
    return 0;
  }
  return value;
}

function booleanOf(
  body: Record<string, unknown>,
  field: string,
  errors: Record<string, string>,
): boolean {
  const value = body[field];
  if (typeof value !== 'boolean') errors[field] = 'REQUIRED';
  return value === true;
}

function textOf(
  body: Record<string, unknown>,
  field: string,
  errors: Record<string, string>,
  max: number,
): string {
  const value = typeof body[field] === 'string' ? (body[field] as string).trim() : '';
  if (value.length === 0 || value.length > max) errors[field] = 'REQUIRED';
  return value;
}

/** a number as the operator types it (spaces and dashes allowed), stored as digits with an optional + */
export function normalizeVoiceEdgeNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[\s-]/g, '');
  return e164Pattern.test(digits) ? digits : null;
}

export function voiceEdgeTrunkId(value: unknown): string {
  if (typeof value !== 'string' || !trunkIdPattern.test(value))
    throw new PlatformProvisioningError('VALIDATION_FAILED', { id: 'INVALID' });
  return value;
}

export function voiceEdgeNumberKey(value: unknown): string {
  const e164 = normalizeVoiceEdgeNumber(value);
  if (!e164) throw new PlatformProvisioningError('NOT_FOUND');
  return e164;
}

export function voiceEdgeTenantInput(body: Record<string, unknown>): VoiceEdgeTenantInput {
  const errors: Record<string, string> = {};
  const maxChannels = body.maxChannels;
  if (
    typeof maxChannels !== 'number' ||
    !Number.isInteger(maxChannels) ||
    maxChannels < 1 ||
    maxChannels > 10_000
  )
    errors.maxChannels = 'INVALID';
  const enabled = booleanOf(body, 'enabled', errors);
  const reason = reasonOf(body, errors);
  const expectedRevision = revisionOf(body, errors, 0);
  fail(errors);
  return { maxChannels: maxChannels as number, enabled, reason, expectedRevision };
}

export function voiceEdgeTrunkInput(body: Record<string, unknown>): VoiceEdgeTrunkInput {
  const errors: Record<string, string> = {};
  const name = textOf(body, 'name', errors, 100);
  const provider = textOf(body, 'provider', errors, 100);
  let tenantId: string | null = null;
  if (body.tenantId !== null && body.tenantId !== undefined && body.tenantId !== '') {
    if (typeof body.tenantId !== 'string' || !uuid.test(body.tenantId)) errors.tenantId = 'INVALID';
    else tenantId = body.tenantId;
  }
  const sourceIp = typeof body.sourceIp === 'string' ? body.sourceIp.trim() : '';
  if (!ipv4.test(sourceIp) && !(sourceIp.includes(':') && ipv6Shape.test(sourceIp)))
    errors.sourceIp = 'INVALID';
  const host = typeof body.host === 'string' ? body.host.trim() : '';
  if (!hostPattern.test(host)) errors.host = 'INVALID';
  const port = body.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    errors.port = 'INVALID';
  const transport = body.transport;
  if (!(VOICE_EDGE_TRANSPORTS as readonly unknown[]).includes(transport))
    errors.transport = 'INVALID';
  const enabled = booleanOf(body, 'enabled', errors);
  const reason = reasonOf(body, errors);
  fail(errors);
  return {
    name,
    provider,
    tenantId,
    sourceIp,
    host,
    port: port as number,
    transport: transport as VoiceEdgeTransport,
    enabled,
    reason,
  };
}

export function voiceEdgeNumberInput(body: Record<string, unknown>): VoiceEdgeNumberInput {
  const errors: Record<string, string> = {};
  const tenantId = typeof body.tenantId === 'string' ? body.tenantId : '';
  if (!uuid.test(tenantId)) errors.tenantId = 'REQUIRED';
  const trunkId = typeof body.trunkId === 'string' ? body.trunkId : '';
  if (!trunkIdPattern.test(trunkId)) errors.trunkId = 'REQUIRED';
  const routeTo = typeof body.routeTo === 'string' ? body.routeTo.trim() : '';
  if (!voiceEdgeRouteKind(routeTo)) errors.routeTo = 'INVALID';
  const enabled = booleanOf(body, 'enabled', errors);
  const reason = reasonOf(body, errors);
  fail(errors);
  return { tenantId, trunkId, routeTo, enabled, reason };
}

export function voiceEdgeRemoval(body: Record<string, unknown>): VoiceEdgeRemoval {
  const errors: Record<string, string> = {};
  const reason = reasonOf(body, errors);
  const expectedRevision = revisionOf(body, errors, 1);
  fail(errors);
  return { reason, expectedRevision };
}

export function voiceEdgeUpdateRevision(body: Record<string, unknown>): number {
  const errors: Record<string, string> = {};
  const revision = revisionOf(body, errors, 1);
  fail(errors);
  return revision;
}

// ── service ────────────────────────────────────────────────────────────────────────────────────────

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  sipDomain: string;
  lifecycleStatus: string;
}

interface TrunkRow {
  id: string;
  name: string;
  provider: string;
  tenant_domain: string | null;
  source_ip: string;
  host: string;
  port: number;
  transport: VoiceEdgeTransport;
  enabled: boolean;
  revision: number;
  updated_at: Date;
}

interface NumberRow {
  e164: string;
  tenant_domain: string;
  trunk_id: string;
  route_to: string;
  enabled: boolean;
  revision: number;
  updated_at: Date;
}

interface TenantEdgeRow {
  tenant_domain: string;
  max_channels: number;
  enabled: boolean;
  revision: number;
  updated_at: Date;
}

interface ChangeRow {
  id: bigint;
  entity: VoiceEdgeChangeView['entity'];
  entity_key: string;
  action: VoiceEdgeChangeView['action'];
  actor: string;
  reason: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  occurred_at: Date;
}

const AUDIT_NOISE = new Set(['revision', 'updated_at']);

function changedFields(row: ChangeRow): string[] {
  const before = row.before ?? {};
  const after = row.after ?? {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => !AUDIT_NOISE.has(key))
    .filter(
      (key) =>
        row.action !== 'update' || JSON.stringify(before[key]) !== JSON.stringify(after[key]),
    )
    .sort();
}

function changeView(row: ChangeRow): VoiceEdgeChangeView {
  return {
    id: row.id.toString(),
    entity: row.entity,
    entityKey: row.entity_key,
    action: row.action,
    actor: row.actor,
    reason: row.reason,
    changedFields: changedFields(row),
    occurredAt: row.occurred_at.toISOString(),
  };
}

/** PostgreSQL errors the database raises for us: unique keys and the tenant triggers of schema.sql */
function translateDatabaseError(error: unknown): never {
  const known = error instanceof Prisma.PrismaClientKnownRequestError ? error : null;
  const message = error instanceof Error ? error.message : '';
  const pgCode = known?.meta && typeof known.meta.code === 'string' ? known.meta.code : null;
  if (pgCode === '23505' || /duplicate key value|already exists/.test(message)) {
    // PostgreSQL names the key column: "Key (source_ip)=(...) already exists"
    if (/Key \(source_ip\)|trunk_source_ip_key/.test(message))
      throw new PlatformProvisioningError('VALIDATION_FAILED', { sourceIp: 'TAKEN' });
    if (/Key \(id\)|trunk_pkey/.test(message))
      throw new PlatformProvisioningError('VALIDATION_FAILED', { id: 'TAKEN' });
    if (/Key \(e164\)|number_pkey/.test(message))
      throw new PlatformProvisioningError('VALIDATION_FAILED', { e164: 'TAKEN' });
  }
  if (/has numbers of other tenants/.test(message))
    throw new PlatformProvisioningError('VALIDATION_FAILED', { tenantId: 'OTHER_TENANT_NUMBERS' });
  if (/but trunk .* belongs to/.test(message))
    throw new PlatformProvisioningError('VALIDATION_FAILED', { trunkId: 'OTHER_TENANT_TRUNK' });
  throw error;
}

export class VoiceEdgeAdminService {
  constructor(
    private readonly edge: PrismaClient,
    private readonly tenants: PrismaClient,
  ) {}

  async overview(): Promise<VoiceEdgeOverview> {
    const [edgeRows, trunkRows, numberRows, changeRows] = await Promise.all([
      this.edge.$queryRaw<TenantEdgeRow[]>`
        SELECT tenant_domain, max_channels, enabled, revision, updated_at
        FROM tenant_edge ORDER BY tenant_domain`,
      this.edge.$queryRaw<TrunkRow[]>`
        SELECT id, name, provider, tenant_domain, host(source_ip) AS source_ip, host, port, transport,
               enabled, revision, updated_at
        FROM trunk ORDER BY provider, id`,
      this.edge.$queryRaw<NumberRow[]>`
        SELECT e164, tenant_domain, trunk_id, route_to, enabled, revision, updated_at
        FROM number ORDER BY e164`,
      this.edge.$queryRaw<ChangeRow[]>`
        SELECT id, entity, entity_key, action, actor, reason, before, after, occurred_at
        FROM edge_change ORDER BY id DESC LIMIT ${RECENT_CHANGES}`,
    ]);
    const tenantRows = await this.tenants.tenant.findMany({
      where: {
        OR: [
          {
            sipDomain: {
              in: [
                ...new Set([
                  ...edgeRows.map((row) => row.tenant_domain),
                  ...trunkRows.flatMap((row) => (row.tenant_domain ? [row.tenant_domain] : [])),
                ]),
              ],
            },
          },
          { lifecycleStatus: 'ACTIVE' },
        ],
      },
      select: { id: true, name: true, slug: true, sipDomain: true, lifecycleStatus: true },
      orderBy: { name: 'asc' },
    });
    const byDomain = new Map(tenantRows.map((row) => [row.sipDomain, row]));
    const ref = (domain: string | null): VoiceEdgeTenantRef | null => {
      const tenant = domain ? byDomain.get(domain) : undefined;
      return tenant
        ? { tenantId: tenant.id, tenantName: tenant.name, tenantSlug: tenant.slug }
        : null;
    };
    const count = <T>(rows: T[], key: (row: T) => string) => {
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
      return counts;
    };
    const numbersPerDomain = count(numberRows, (row) => row.tenant_domain);
    const numbersPerTrunk = count(numberRows, (row) => row.trunk_id);
    const onEdge = new Set(edgeRows.map((row) => row.tenant_domain));
    return {
      tenants: edgeRows.map((row) => ({
        sipDomain: row.tenant_domain,
        tenant: ref(row.tenant_domain),
        maxChannels: row.max_channels,
        enabled: row.enabled,
        revision: row.revision,
        updatedAt: row.updated_at.toISOString(),
        numberCount: numbersPerDomain.get(row.tenant_domain) ?? 0,
      })),
      trunks: trunkRows.map((row) => ({
        id: row.id,
        name: row.name,
        provider: row.provider,
        sipDomain: row.tenant_domain,
        tenant: ref(row.tenant_domain),
        sourceIp: row.source_ip,
        host: row.host,
        port: row.port,
        transport: row.transport,
        enabled: row.enabled,
        revision: row.revision,
        updatedAt: row.updated_at.toISOString(),
        numberCount: numbersPerTrunk.get(row.id) ?? 0,
      })),
      numbers: numberRows.map((row) => ({
        e164: row.e164,
        sipDomain: row.tenant_domain,
        tenant: ref(row.tenant_domain),
        trunkId: row.trunk_id,
        routeTo: row.route_to,
        routeKind: voiceEdgeRouteKind(row.route_to),
        enabled: row.enabled,
        revision: row.revision,
        updatedAt: row.updated_at.toISOString(),
      })),
      availableTenants: tenantRows
        .filter((row) => row.lifecycleStatus === 'ACTIVE' && !onEdge.has(row.sipDomain))
        .map((row) => ({
          tenantId: row.id,
          tenantName: row.name,
          tenantSlug: row.slug,
          sipDomain: row.sipDomain,
        })),
      recentChanges: changeRows.map(changeView),
    };
  }

  /** the latest changes of one row, newest first */
  async changes(
    entity: VoiceEdgeChangeView['entity'],
    key: string,
  ): Promise<VoiceEdgeChangeView[]> {
    const rows = await this.edge.$queryRaw<ChangeRow[]>`
      SELECT id, entity, entity_key, action, actor, reason, before, after, occurred_at
      FROM edge_change WHERE entity = ${entity} AND entity_key = ${key}
      ORDER BY id DESC LIMIT ${ENTITY_CHANGES}`;
    return rows.map(changeView);
  }

  /** puts a tenant on the edge (expectedRevision 0) or changes its ceiling / turns it off */
  async setTenant(tenantId: string, input: VoiceEdgeTenantInput, actor: string): Promise<void> {
    const tenant = await this.requireTenant(tenantId);
    await this.write(actor, input.reason, async (tx) => {
      if (input.expectedRevision === 0) {
        if (tenant.lifecycleStatus !== 'ACTIVE')
          throw new PlatformProvisioningError('INVALID_STATE_TRANSITION');
        const inserted = await tx.$executeRaw`
          INSERT INTO tenant_edge (tenant_domain, max_channels, enabled)
          VALUES (${tenant.sipDomain}, ${input.maxChannels}, ${input.enabled})
          ON CONFLICT (tenant_domain) DO NOTHING`;
        if (inserted !== 1) throw new PlatformProvisioningError('REVISION_CONFLICT');
        return;
      }
      const updated = await tx.$executeRaw`
        UPDATE tenant_edge SET max_channels = ${input.maxChannels}, enabled = ${input.enabled}
        WHERE tenant_domain = ${tenant.sipDomain} AND revision = ${input.expectedRevision}`;
      if (updated !== 1) await this.conflictOrMissing(tx, 'tenant_edge', tenant.sipDomain);
    });
  }

  async createTrunk(id: string, input: VoiceEdgeTrunkInput, actor: string): Promise<void> {
    const domain = await this.trunkDomain(input.tenantId);
    await this.write(actor, input.reason, async (tx) => {
      await tx.$executeRaw`
        INSERT INTO trunk (id, name, provider, tenant_domain, source_ip, host, port, transport, enabled)
        VALUES (${id}, ${input.name}, ${input.provider}, ${domain}, ${input.sourceIp}::inet, ${input.host},
                ${input.port}, ${input.transport}, ${input.enabled})`;
    });
  }

  async updateTrunk(
    id: string,
    input: VoiceEdgeTrunkInput,
    expectedRevision: number,
    actor: string,
  ): Promise<void> {
    const domain = await this.trunkDomain(input.tenantId);
    await this.write(actor, input.reason, async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE trunk SET name = ${input.name}, provider = ${input.provider}, tenant_domain = ${domain},
               source_ip = ${input.sourceIp}::inet, host = ${input.host}, port = ${input.port},
               transport = ${input.transport}, enabled = ${input.enabled}
        WHERE id = ${id} AND revision = ${expectedRevision}`;
      if (updated !== 1) await this.conflictOrMissing(tx, 'trunk', id);
    });
  }

  /** only a trunk that is turned off and has no number left, so no live route disappears by accident */
  async deleteTrunk(id: string, removal: VoiceEdgeRemoval, actor: string): Promise<void> {
    await this.write(actor, removal.reason, async (tx) => {
      const [row] = await tx.$queryRaw<{ enabled: boolean; revision: number; numbers: bigint }[]>`
        SELECT t.enabled, t.revision, (SELECT count(*) FROM number n WHERE n.trunk_id = t.id) AS numbers
        FROM trunk t WHERE t.id = ${id} FOR UPDATE`;
      if (!row) throw new PlatformProvisioningError('NOT_FOUND');
      if (row.revision !== removal.expectedRevision)
        throw new PlatformProvisioningError('REVISION_CONFLICT');
      if (row.enabled)
        throw new PlatformProvisioningError('VALIDATION_FAILED', { enabled: 'MUST_BE_OFF' });
      if (row.numbers > 0n)
        throw new PlatformProvisioningError('VALIDATION_FAILED', { trunk: 'HAS_NUMBERS' });
      await tx.$executeRaw`DELETE FROM trunk WHERE id = ${id}`;
    });
  }

  async createNumber(e164: string, input: VoiceEdgeNumberInput, actor: string): Promise<void> {
    const domain = await this.numberDomain(input.tenantId);
    await this.write(actor, input.reason, async (tx) => {
      await this.requireTrunk(tx, input.trunkId);
      await tx.$executeRaw`
        INSERT INTO number (e164, tenant_domain, trunk_id, route_to, enabled)
        VALUES (${e164}, ${domain}, ${input.trunkId}, ${input.routeTo}, ${input.enabled})`;
    });
  }

  async updateNumber(
    e164: string,
    input: VoiceEdgeNumberInput,
    expectedRevision: number,
    actor: string,
  ): Promise<void> {
    const domain = await this.numberDomain(input.tenantId);
    await this.write(actor, input.reason, async (tx) => {
      await this.requireTrunk(tx, input.trunkId);
      const updated = await tx.$executeRaw`
        UPDATE number SET tenant_domain = ${domain}, trunk_id = ${input.trunkId},
               route_to = ${input.routeTo}, enabled = ${input.enabled}
        WHERE e164 = ${e164} AND revision = ${expectedRevision}`;
      if (updated !== 1) await this.conflictOrMissing(tx, 'number', e164);
    });
  }

  /** only a number that is turned off, so an answering number is never removed in one step */
  async deleteNumber(e164: string, removal: VoiceEdgeRemoval, actor: string): Promise<void> {
    await this.write(actor, removal.reason, async (tx) => {
      const [row] = await tx.$queryRaw<{ enabled: boolean; revision: number }[]>`
        SELECT enabled, revision FROM number WHERE e164 = ${e164} FOR UPDATE`;
      if (!row) throw new PlatformProvisioningError('NOT_FOUND');
      if (row.revision !== removal.expectedRevision)
        throw new PlatformProvisioningError('REVISION_CONFLICT');
      if (row.enabled)
        throw new PlatformProvisioningError('VALIDATION_FAILED', { enabled: 'MUST_BE_OFF' });
      await tx.$executeRaw`DELETE FROM number WHERE e164 = ${e164}`;
    });
  }

  // ── helpers ──

  private async write(
    actor: string,
    reason: string,
    body: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    try {
      await this.edge.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT set_config('voice_edge.actor', ${actor}, true),
                 set_config('voice_edge.reason', ${reason}, true)`;
        await body(tx);
      });
    } catch (error) {
      if (error instanceof PlatformProvisioningError) throw error;
      translateDatabaseError(error);
    }
  }

  private async conflictOrMissing(
    tx: Prisma.TransactionClient,
    entity: 'tenant_edge' | 'trunk' | 'number',
    key: string,
  ): Promise<never> {
    const rows =
      entity === 'tenant_edge'
        ? await tx.$queryRaw<unknown[]>`SELECT 1 FROM tenant_edge WHERE tenant_domain = ${key}`
        : entity === 'trunk'
          ? await tx.$queryRaw<unknown[]>`SELECT 1 FROM trunk WHERE id = ${key}`
          : await tx.$queryRaw<unknown[]>`SELECT 1 FROM number WHERE e164 = ${key}`;
    throw new PlatformProvisioningError(rows.length > 0 ? 'REVISION_CONFLICT' : 'NOT_FOUND');
  }

  private async requireTrunk(tx: Prisma.TransactionClient, trunkId: string): Promise<void> {
    const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM trunk WHERE id = ${trunkId}`;
    if (rows.length === 0)
      throw new PlatformProvisioningError('VALIDATION_FAILED', { trunkId: 'NOT_FOUND' });
  }

  private async requireTenant(tenantId: string): Promise<TenantRow> {
    if (!uuid.test(tenantId)) throw new PlatformProvisioningError('NOT_FOUND');
    const tenant = await this.tenants.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, slug: true, sipDomain: true, lifecycleStatus: true },
    });
    if (!tenant) throw new PlatformProvisioningError('NOT_FOUND');
    return tenant;
  }

  /** the SIP domain of a tenant that is already on the edge; a field error otherwise */
  private async edgeDomain(tenantId: string, field: string): Promise<string> {
    const tenant = await this.tenants.tenant.findUnique({
      where: { id: tenantId },
      select: { sipDomain: true },
    });
    if (!tenant) throw new PlatformProvisioningError('VALIDATION_FAILED', { [field]: 'NOT_FOUND' });
    const rows = await this.edge.$queryRaw<unknown[]>`
      SELECT 1 FROM tenant_edge WHERE tenant_domain = ${tenant.sipDomain}`;
    if (rows.length === 0)
      throw new PlatformProvisioningError('VALIDATION_FAILED', { [field]: 'NOT_ON_EDGE' });
    return tenant.sipDomain;
  }

  private trunkDomain(tenantId: string | null): Promise<string | null> {
    return tenantId === null ? Promise.resolve(null) : this.edgeDomain(tenantId, 'tenantId');
  }

  private numberDomain(tenantId: string): Promise<string> {
    return this.edgeDomain(tenantId, 'tenantId');
  }
}
