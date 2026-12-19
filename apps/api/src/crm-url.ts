import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  CRM_URL_OPEN_ON,
  checkCrmUrlTemplate,
  lacksCrmIdentifier,
  renderCrmUrl,
  type CrmUrlOpenOn,
  type CrmUrlRejection,
  type CrmUrlValues,
} from '@d-contact/shared';
import { effectiveScreenPopLevel, projectScreenPop } from '@d-contact/dphone-embed';
import type { ScreenPopDisclosurePort, ScreenPopService } from './screen-pop.js';

/**
 * #1340 (B1, ADR-039 item 10): the CRM page D-Phone desktop opens for an Agent's call. The Admin sets one https URL
 * template per tenant; the server renders it for one call of one Agent, so the privacy rules of screen-pop are decided
 * here and never by the app. No row or an empty template = off.
 */

type Tx = Prisma.TransactionClient;
export type CrmUrlActor = { tenantId: string; userId: string };

export interface CrmUrlSettings {
  urlTemplate: string;
  openOn: CrmUrlOpenOn;
}
const DEFAULTS: CrmUrlSettings = Object.freeze({ urlTemplate: '', openOn: 'ANSWERED' });
const KEYS = ['urlTemplate', 'openOn'] as const;

export type CrmUrlErrorCode = 'VALIDATION_FAILED' | 'FORBIDDEN' | 'REVISION_CONFLICT' | 'NOT_FOUND';
export class CrmUrlError extends Error {
  constructor(
    readonly code: CrmUrlErrorCode,
    readonly field?: string,
    readonly reason?: CrmUrlRejection | 'INVALID',
  ) {
    super(code);
  }
}

export function parseCrmUrlInput(body: unknown): { expectedRevision: number } & CrmUrlSettings {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new CrmUrlError('VALIDATION_FAILED');
  const input = body as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(
    (key) => key !== 'expectedRevision' && !(KEYS as readonly string[]).includes(key),
  );
  if (unknownKey) throw new CrmUrlError('VALIDATION_FAILED', unknownKey);
  const revision = input.expectedRevision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0)
    throw new CrmUrlError('VALIDATION_FAILED', 'expectedRevision');
  if (typeof input.urlTemplate !== 'string')
    throw new CrmUrlError('VALIDATION_FAILED', 'urlTemplate', 'INVALID');
  const urlTemplate = input.urlTemplate.trim();
  if (urlTemplate) {
    const checked = checkCrmUrlTemplate(urlTemplate);
    if (!checked.ok) throw new CrmUrlError('VALIDATION_FAILED', 'urlTemplate', checked.reason);
  }
  const openOn = input.openOn;
  if (!(CRM_URL_OPEN_ON as readonly unknown[]).includes(openOn))
    throw new CrmUrlError('VALIDATION_FAILED', 'openOn', 'INVALID');
  return { expectedRevision: revision, urlTemplate, openOn: openOn as CrmUrlOpenOn };
}

/**
 * The audit is append-only, and a template may carry a key of the customer's CRM that could never be purged. So it
 * keeps the origin and a short hash of the template: enough to tell that it changed, and to what site.
 */
function auditForm(settings: CrmUrlSettings): CrmUrlSettings {
  const checked = settings.urlTemplate ? checkCrmUrlTemplate(settings.urlTemplate) : undefined;
  const hash = createHash('sha256').update(settings.urlTemplate).digest('hex').slice(0, 16);
  return {
    openOn: settings.openOn,
    urlTemplate: !settings.urlTemplate
      ? ''
      : `${checked?.ok ? checked.origin : 'unknown'} sha256:${hash}`,
  };
}

async function requireAdmin(tx: Tx, actor: CrmUrlActor): Promise<void> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN') throw new CrmUrlError('FORBIDDEN');
}

function settingsOf(
  row: { urlTemplate: string; openOn: string } | null | undefined,
): CrmUrlSettings {
  if (!row) return { ...DEFAULTS };
  return {
    urlTemplate: row.urlTemplate,
    openOn: row.openOn === 'RINGING' ? 'RINGING' : 'ANSWERED',
  };
}

async function view(tx: Tx, tenantId: string) {
  const row = await tx.tenantCrmUrlSetting.findUnique({ where: { tenantId } });
  const by = row?.updatedByUserId
    ? await tx.user.findFirst({
        where: { tenantId, id: row.updatedByUserId },
        select: { displayName: true },
      })
    : null;
  const settings = settingsOf(row);
  const checked = settings.urlTemplate ? checkCrmUrlTemplate(settings.urlTemplate) : null;
  return {
    settings: { revision: row?.revision ?? 0, ...settings },
    origin: checked?.ok ? checked.origin : null,
    lastSaved: row ? { at: row.updatedAt.toISOString(), byName: by?.displayName ?? null } : null,
  };
}
export type CrmUrlView = Awaited<ReturnType<typeof view>>;

export function readCrmUrl(database: PrismaClient, actor: CrmUrlActor): Promise<CrmUrlView> {
  return withTenantDatabaseTransaction(database, actor.tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    return view(tx, actor.tenantId);
  });
}

export function saveCrmUrl(
  database: PrismaClient,
  actor: CrmUrlActor,
  body: unknown,
  correlationId: string,
): Promise<CrmUrlView> {
  const { expectedRevision, ...asked } = parseCrmUrlInput(body);
  const { tenantId } = actor;
  return withTenantDatabaseTransaction(database, tenantId, async (tx) => {
    await requireAdmin(tx, actor);
    // the first save has no row to lock
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:crm-url:${tenantId}`}, 0))`,
    );
    const current = await tx.tenantCrmUrlSetting.findUnique({ where: { tenantId } });
    if ((current?.revision ?? 0) !== expectedRevision) throw new CrmUrlError('REVISION_CONFLICT');
    const before = settingsOf(current);
    const changedKeys = KEYS.filter((key) => before[key] !== asked[key]);
    if (changedKeys.length) {
      const data = { ...asked, updatedByUserId: actor.userId, updatedAt: new Date() };
      if (current)
        await tx.tenantCrmUrlSetting.update({
          where: { tenantId },
          data: { ...data, revision: current.revision + 1 },
        });
      else await tx.tenantCrmUrlSetting.create({ data: { tenantId, ...data } });
      await tx.tenantCrmUrlAuditEvent.create({
        data: {
          tenantId,
          actorUserId: actor.userId,
          changedKeys: [...changedKeys],
          before: { ...auditForm(before) },
          after: { ...auditForm(asked) },
          correlationId,
        },
      });
    }
    return view(tx, tenantId);
  });
}

/** `ANSWERED`: the Agent took the call; `RINGING`: it is offered. A template set to open on ringing also opens on answer. */
export type CrmUrlMoment = 'RINGING' | 'ANSWERED';

export type CrmUrlOutcome =
  /** the tenant has no template */
  | { status: 'off' }
  /** the template opens at another moment */
  | { status: 'later' }
  /** embed holds the Agent's lease: the CRM pops by itself */
  | { status: 'embedded' }
  /** the call is over: its customer values are not given out any more */
  | { status: 'ended' }
  /** the template needs a customer identifier and the rules leave none */
  | { status: 'no_identifier' }
  | { status: 'open'; url: string; origin: string };

export class CrmUrlRenderService {
  constructor(
    private readonly database: PrismaClient,
    private readonly deps: {
      screenPop: Pick<ScreenPopService, 'loadSource'>;
      disclosure: ScreenPopDisclosurePort;
    },
  ) {}

  async render(
    actor: CrmUrlActor,
    input: { interactionId: string; moment: CrmUrlMoment },
  ): Promise<CrmUrlOutcome> {
    const { tenantId } = actor;
    const gate = await withTenantDatabaseTransaction(this.database, tenantId, async (tx) => {
      const settings = settingsOf(await tx.tenantCrmUrlSetting.findUnique({ where: { tenantId } }));
      if (!settings.urlTemplate) return { status: 'off' as const };
      if (settings.openOn === 'ANSWERED' && input.moment !== 'ANSWERED')
        return { status: 'later' as const };
      const lease = await tx.agentWorkSessionLease.findFirst({
        where: { tenantId, userId: actor.userId, releasedAt: null, expiresAt: { gt: new Date() } },
        select: { surface: true },
      });
      return lease?.surface === 'embedded'
        ? { status: 'embedded' as const }
        : { status: 'ready' as const, template: settings.urlTemplate, openOn: settings.openOn };
    });
    if (gate.status !== 'ready') return gate;

    const source = await this.deps.screenPop.loadSource(actor, input.interactionId);
    // not the Agent's own call (also after a transfer to someone else), or not a call of the tenant
    if (!source) throw new CrmUrlError('NOT_FOUND');
    // the state of the call decides, not the moment the app says: an ended call gives nothing, and a page set for the
    // answer is not given while the call still rings
    if (source.callState === 'ENDED') return { status: 'ended' };
    if (source.callState === 'RINGING' && gate.openOn === 'ANSWERED') return { status: 'later' };
    const decision = await this.deps.disclosure.check({
      tenantId,
      agentUserId: actor.userId,
      contactId: source.contactId ?? null,
    });
    // the tenant chose to put the variables in the URL, so the base is the widest level; the same disclosure rules
    // as the embedded screen-pop then lower it (team without VIEW scope, restricted contact)
    const effective = effectiveScreenPopLevel('contact', decision);
    if (!effective) return { status: 'off' };
    const message = projectScreenPop({
      requestId: 'crm-url',
      source,
      level: effective.level,
      decision,
    });
    const values: CrmUrlValues = {
      interactionId: message.interactionId,
      contactId: message.contactId ?? '',
      queue: message.queue?.name ?? '',
      phone: message.ani ?? '',
    };
    const checked = checkCrmUrlTemplate(gate.template);
    // a template that no longer passes (a rule tightened after it was saved) opens nothing
    if (!checked.ok) return { status: 'off' };
    if (lacksCrmIdentifier(checked.variables, values)) return { status: 'no_identifier' };
    return { status: 'open', url: renderCrmUrl(gate.template, values), origin: checked.origin };
  }
}
