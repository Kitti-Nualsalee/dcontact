/**
 * #1194: trunks of each provider, numbers and tenant ceilings on the voice edge — drafts, client checks and the
 * mapping of server field errors. Texts are message keys, translated at render time.
 */
import type { MessageKey } from './i18n/messages.js';

export type VoiceEdgeRouteKind = 'DIRECT_QUEUE' | 'IVR' | 'MANAGED_QUEUE' | 'PHONE';
export type VoiceEdgeTransport = 'udp' | 'tcp';
export const VOICE_EDGE_ROUTE_KINDS: readonly VoiceEdgeRouteKind[] = [
  'DIRECT_QUEUE',
  'IVR',
  'MANAGED_QUEUE',
  'PHONE',
];

export interface VoiceEdgeTenantRef {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
}

export interface VoiceEdgeTenant {
  sipDomain: string;
  tenant: VoiceEdgeTenantRef | null;
  maxChannels: number;
  enabled: boolean;
  revision: number;
  updatedAt: string;
  numberCount: number;
}

export interface VoiceEdgeTrunk {
  id: string;
  name: string;
  provider: string;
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

export interface VoiceEdgeNumber {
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

export interface VoiceEdgeChange {
  id: string;
  entity: 'tenant_edge' | 'trunk' | 'number';
  entityKey: string;
  action: 'create' | 'update' | 'delete';
  actor: string;
  reason: string;
  changedFields: string[];
  occurredAt: string;
}

export interface VoiceEdgeOverview {
  tenants: VoiceEdgeTenant[];
  trunks: VoiceEdgeTrunk[];
  numbers: VoiceEdgeNumber[];
  availableTenants: (VoiceEdgeTenantRef & { sipDomain: string })[];
  recentChanges: VoiceEdgeChange[];
}

/** what an internal number does, in the same ranges FreeSWITCH accepts (infra/freeswitch pstn.xml) */
export function routeKindOf(routeTo: string): VoiceEdgeRouteKind | null {
  if (routeTo === '2000') return 'DIRECT_QUEUE';
  if (routeTo === '2001') return 'IVR';
  if (/^200[2-9]$/.test(routeTo)) return 'MANAGED_QUEUE';
  if (/^3[0-9]{3}$/.test(routeTo)) return 'PHONE';
  return null;
}

export const ROUTE_KIND_LABELS: Record<VoiceEdgeRouteKind, MessageKey> = {
  DIRECT_QUEUE: 'voiceEdge.route.DIRECT_QUEUE',
  IVR: 'voiceEdge.route.IVR',
  MANAGED_QUEUE: 'voiceEdge.route.MANAGED_QUEUE',
  PHONE: 'voiceEdge.route.PHONE',
};

export const CHANGE_ENTITY_LABELS: Record<VoiceEdgeChange['entity'], MessageKey> = {
  tenant_edge: 'voiceEdge.changes.entity.tenant_edge',
  trunk: 'voiceEdge.changes.entity.trunk',
  number: 'voiceEdge.changes.entity.number',
};

export const CHANGE_ACTION_LABELS: Record<VoiceEdgeChange['action'], MessageKey> = {
  create: 'voiceEdge.changes.action.create',
  update: 'voiceEdge.changes.action.update',
  delete: 'voiceEdge.changes.action.delete',
};

export const CHANGE_FIELD_LABELS = {
  tenant_domain: 'voiceEdge.changes.field.tenant_domain',
  max_channels: 'voiceEdge.changes.field.max_channels',
  enabled: 'voiceEdge.changes.field.enabled',
  id: 'voiceEdge.changes.field.id',
  name: 'voiceEdge.changes.field.name',
  provider: 'voiceEdge.changes.field.provider',
  source_ip: 'voiceEdge.changes.field.source_ip',
  host: 'voiceEdge.changes.field.host',
  port: 'voiceEdge.changes.field.port',
  transport: 'voiceEdge.changes.field.transport',
  e164: 'voiceEdge.changes.field.e164',
  trunk_id: 'voiceEdge.changes.field.trunk_id',
  route_to: 'voiceEdge.changes.field.route_to',
} as const satisfies Record<string, MessageKey>;

const reasonError = (reason: string): MessageKey | undefined =>
  reason.trim().length < 3 || reason.trim().length > 500 ? 'voiceEdge.invalid.reason' : undefined;

const compact = <T extends Record<string, MessageKey | undefined>>(errors: T) =>
  Object.fromEntries(Object.entries(errors).filter(([, value]) => value)) as Partial<
    Record<keyof T, MessageKey>
  >;

// ── trunk ──

export interface TrunkDraft {
  id: string;
  name: string;
  provider: string;
  /** '' = shared trunk */
  tenantId: string;
  sourceIp: string;
  host: string;
  port: string;
  transport: VoiceEdgeTransport;
  enabled: boolean;
  reason: string;
}
export type TrunkField =
  | 'id'
  | 'name'
  | 'provider'
  | 'tenantId'
  | 'sourceIp'
  | 'host'
  | 'port'
  | 'transport'
  | 'reason'
  | 'enabled';
export type TrunkErrors = Partial<Record<TrunkField, MessageKey>>;

export const EMPTY_TRUNK: TrunkDraft = {
  id: '',
  name: '',
  provider: '',
  tenantId: '',
  sourceIp: '',
  host: '',
  port: '5060',
  transport: 'udp',
  enabled: true,
  reason: '',
};

export function trunkDraft(trunk: VoiceEdgeTrunk): TrunkDraft {
  return {
    id: trunk.id,
    name: trunk.name,
    provider: trunk.provider,
    tenantId: trunk.tenant?.tenantId ?? '',
    sourceIp: trunk.sourceIp,
    host: trunk.host,
    port: String(trunk.port),
    transport: trunk.transport,
    enabled: trunk.enabled,
    reason: '',
  };
}

const ipv4 =
  /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

export function validateTrunkDraft(draft: TrunkDraft, isNew: boolean): TrunkErrors {
  const port = Number(draft.port);
  const ip = draft.sourceIp.trim();
  return compact({
    id: isNew && !/^[a-z0-9-]{1,64}$/.test(draft.id) ? 'voiceEdge.invalid.trunkId' : undefined,
    name:
      !draft.name.trim() || draft.name.trim().length > 100 ? 'voiceEdge.invalid.name' : undefined,
    provider:
      !draft.provider.trim() || draft.provider.trim().length > 100
        ? 'voiceEdge.invalid.provider'
        : undefined,
    sourceIp:
      !ipv4.test(ip) && !(ip.includes(':') && /^[0-9A-Fa-f:.]{2,45}$/.test(ip))
        ? 'voiceEdge.invalid.sourceIp'
        : undefined,
    host: !/^[A-Za-z0-9.:-]{1,253}$/.test(draft.host.trim()) ? 'voiceEdge.invalid.host' : undefined,
    port:
      !/^[0-9]{1,5}$/.test(draft.port) || port < 1 || port > 65535
        ? 'voiceEdge.invalid.port'
        : undefined,
    reason: reasonError(draft.reason),
  }) as TrunkErrors;
}

export function trunkBody(draft: TrunkDraft, expectedRevision?: number) {
  return {
    ...(expectedRevision === undefined ? { id: draft.id } : { expectedRevision }),
    name: draft.name.trim(),
    provider: draft.provider.trim(),
    tenantId: draft.tenantId || null,
    sourceIp: draft.sourceIp.trim(),
    host: draft.host.trim(),
    port: Number(draft.port),
    transport: draft.transport,
    enabled: draft.enabled,
    reason: draft.reason.trim(),
  };
}

// ── number ──

export interface NumberDraft {
  e164: string;
  tenantId: string;
  trunkId: string;
  routeKind: VoiceEdgeRouteKind;
  /** the internal number for a managed queue (2002–2009) or a Phone line (3000–3999) */
  routeCode: string;
  enabled: boolean;
  reason: string;
}
export type NumberField = 'e164' | 'tenantId' | 'trunkId' | 'routeCode' | 'reason' | 'enabled';
export type NumberErrors = Partial<Record<NumberField, MessageKey>>;

export const EMPTY_NUMBER: NumberDraft = {
  e164: '',
  tenantId: '',
  trunkId: '',
  routeKind: 'DIRECT_QUEUE',
  routeCode: '',
  enabled: true,
  reason: '',
};

export function numberDraft(number: VoiceEdgeNumber): NumberDraft {
  const kind = number.routeKind ?? 'DIRECT_QUEUE';
  return {
    e164: number.e164,
    tenantId: number.tenant?.tenantId ?? '',
    trunkId: number.trunkId,
    routeKind: kind,
    routeCode: kind === 'MANAGED_QUEUE' || kind === 'PHONE' ? number.routeTo : '',
    enabled: number.enabled,
    reason: '',
  };
}

export function routeToOf(draft: Pick<NumberDraft, 'routeKind' | 'routeCode'>): string {
  if (draft.routeKind === 'DIRECT_QUEUE') return '2000';
  if (draft.routeKind === 'IVR') return '2001';
  return draft.routeCode.trim();
}

/** trunks a number of this tenant may use: shared trunks and the tenant's own */
export function trunksForTenant(trunks: VoiceEdgeTrunk[], tenantId: string): VoiceEdgeTrunk[] {
  return trunks.filter((trunk) => !trunk.tenant || trunk.tenant.tenantId === tenantId);
}

export function validateNumberDraft(
  draft: NumberDraft,
  isNew: boolean,
  trunks: VoiceEdgeTrunk[],
): NumberErrors {
  const routeTo = routeToOf(draft);
  const trunk = trunks.find((item) => item.id === draft.trunkId);
  return compact({
    e164:
      isNew && !/^\+?[0-9]{3,20}$/.test(draft.e164.replace(/[\s-]/g, ''))
        ? 'voiceEdge.invalid.e164'
        : undefined,
    tenantId: !draft.tenantId ? 'voiceEdge.invalid.tenant' : undefined,
    trunkId: !trunk
      ? 'voiceEdge.invalid.trunk'
      : trunk.tenant && trunk.tenant.tenantId !== draft.tenantId
        ? 'voiceEdge.invalid.trunkOtherTenant'
        : undefined,
    routeCode:
      routeKindOf(routeTo) !== draft.routeKind
        ? draft.routeKind === 'PHONE'
          ? 'voiceEdge.invalid.routePhone'
          : 'voiceEdge.invalid.routeManaged'
        : undefined,
    reason: reasonError(draft.reason),
  }) as NumberErrors;
}

export function numberBody(draft: NumberDraft, expectedRevision?: number) {
  return {
    ...(expectedRevision === undefined
      ? { e164: draft.e164.replace(/[\s-]/g, '') }
      : { expectedRevision }),
    tenantId: draft.tenantId,
    trunkId: draft.trunkId,
    routeTo: routeToOf(draft),
    enabled: draft.enabled,
    reason: draft.reason.trim(),
  };
}

// ── tenant on the edge ──

export interface EdgeTenantDraft {
  tenantId: string;
  maxChannels: string;
  enabled: boolean;
  reason: string;
}
export type EdgeTenantField = 'tenantId' | 'maxChannels' | 'reason';
export type EdgeTenantErrors = Partial<Record<EdgeTenantField, MessageKey>>;

export function edgeTenantDraft(tenant?: VoiceEdgeTenant): EdgeTenantDraft {
  return {
    tenantId: tenant?.tenant?.tenantId ?? '',
    maxChannels: String(tenant?.maxChannels ?? 10),
    enabled: tenant?.enabled ?? true,
    reason: '',
  };
}

export function validateEdgeTenantDraft(draft: EdgeTenantDraft): EdgeTenantErrors {
  const max = Number(draft.maxChannels);
  return compact({
    tenantId: !draft.tenantId ? 'voiceEdge.invalid.tenant' : undefined,
    maxChannels:
      !/^[0-9]{1,5}$/.test(draft.maxChannels) || max < 1 || max > 10_000
        ? 'voiceEdge.invalid.maxChannels'
        : undefined,
    reason: reasonError(draft.reason),
  }) as EdgeTenantErrors;
}

export function edgeTenantBody(draft: EdgeTenantDraft, expectedRevision: number) {
  return {
    maxChannels: Number(draft.maxChannels),
    enabled: draft.enabled,
    reason: draft.reason.trim(),
    expectedRevision,
  };
}

// ── server field errors ──

const SERVER_ERRORS: Record<string, Record<string, MessageKey>> = {
  id: { TAKEN: 'voiceEdge.server.idTaken', INVALID: 'voiceEdge.invalid.trunkId' },
  sourceIp: { TAKEN: 'voiceEdge.server.sourceIpTaken', INVALID: 'voiceEdge.invalid.sourceIp' },
  e164: { TAKEN: 'voiceEdge.server.e164Taken', INVALID: 'voiceEdge.invalid.e164' },
  tenantId: {
    NOT_ON_EDGE: 'voiceEdge.server.tenantNotOnEdge',
    OTHER_TENANT_NUMBERS: 'voiceEdge.server.otherTenantNumbers',
    NOT_FOUND: 'voiceEdge.invalid.tenant',
    REQUIRED: 'voiceEdge.invalid.tenant',
    INVALID: 'voiceEdge.invalid.tenant',
  },
  trunkId: {
    OTHER_TENANT_TRUNK: 'voiceEdge.invalid.trunkOtherTenant',
    NOT_FOUND: 'voiceEdge.invalid.trunk',
    REQUIRED: 'voiceEdge.invalid.trunk',
  },
  routeTo: { INVALID: 'voiceEdge.invalid.routeManaged' },
  name: { REQUIRED: 'voiceEdge.invalid.name' },
  provider: { REQUIRED: 'voiceEdge.invalid.provider' },
  host: { INVALID: 'voiceEdge.invalid.host' },
  port: { INVALID: 'voiceEdge.invalid.port' },
  maxChannels: { INVALID: 'voiceEdge.invalid.maxChannels' },
  reason: { REQUIRED: 'voiceEdge.invalid.reason' },
  enabled: { MUST_BE_OFF: 'voiceEdge.server.mustBeOff' },
  trunk: { HAS_NUMBERS: 'voiceEdge.server.hasNumbers' },
};

/** maps server field errors to fields of the form; `routeTo` shows on the route code field */
export function voiceEdgeServerErrors(
  fieldErrors: Record<string, string> | undefined,
): Partial<Record<string, MessageKey>> {
  const errors: Partial<Record<string, MessageKey>> = {};
  for (const [field, code] of Object.entries(fieldErrors ?? {})) {
    const key = SERVER_ERRORS[field]?.[code];
    if (!key) continue;
    errors[field === 'routeTo' ? 'routeCode' : field] = key;
  }
  return errors;
}

/** a trunk or a number is removed only after it is turned off; a trunk only when no number is left */
export function canRemoveTrunk(trunk: VoiceEdgeTrunk): boolean {
  return !trunk.enabled && trunk.numberCount === 0;
}

/**
 * #1194 the audit actor is the Keycloak subject (no names or emails in tokens or the audit, #387):
 * the operator's own changes read "you", a subject is cut to its last 8 characters, other actors stay as they are
 */
export function actorLabel(actor: string, selfSubject: string): { self: boolean; short: string } {
  if (actor === selfSubject) return { self: true, short: '' };
  return { self: false, short: /^[0-9a-f-]{36}$/.test(actor) ? `…${actor.slice(-8)}` : actor };
}
