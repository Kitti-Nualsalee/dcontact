/**
 * #1201: flow authoring for the tenant admin (ADR-042 §4, §5, §8).
 *
 * - Only a draft is editable; publishing compiles it, archives the version that was live and moves the
 *   flow's pointer. Running work keeps the version it started with.
 * - Publishing is refused while the compiler reports an error or a referenced queue / business-hours
 *   schedule is missing or not usable. The diagnostics come back to the designer.
 * - An entry point (web chat widget, LINE Official Account) is bound to a flow, not to a version, and only
 *   to a flow that has a published version. Unbinding (null) brings back the direct-to-queue behaviour.
 * - Admins write; Supervisors read. Every change writes an audit event in the same transaction.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  FLOW_SCHEMA_VERSION,
  compileFlow,
  validateBusinessHours,
  type CompiledFlowV1,
  type FlowDiagnostic,
  type FlowDocumentV1,
  type FlowFamily,
} from '@d-contact/flow-engine';
import { FlowError, flowUuid } from './flow-errors.js';
import { runDetail, runList, runSummary } from './flow-runs.js';

type Tx = Prisma.TransactionClient;

export interface FlowActor {
  tenantId: string;
  userId: string;
}

export type FlowEntryKind = 'WEBCHAT_WIDGET' | 'LINE_CHANNEL';
export const FLOW_ENTRY_KINDS: readonly FlowEntryKind[] = ['WEBCHAT_WIDGET', 'LINE_CHANNEL'];

export interface FlowEntryView {
  kind: FlowEntryKind;
  id: string;
  name: string;
  enabled: boolean;
  flowId: string | null;
  revision: number;
}

export interface FlowSummaryView {
  id: string;
  name: string;
  description: string;
  family: FlowFamily;
  revision: number;
  publishedVersion: number | null;
  draftVersion: number | null;
  updatedAt: string;
  entries: FlowEntryView[];
}

export interface FlowVersionView {
  id: string;
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  note: string;
  updatedAt: string;
  publishedAt: string | null;
}

const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;
const NOTE_MAX = 500;

async function roleOf(tx: Tx, actor: FlowActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new FlowError('FORBIDDEN');
  return user.role;
}

async function requireAdmin(tx: Tx, actor: FlowActor): Promise<void> {
  if ((await roleOf(tx, actor)) !== 'ADMIN') throw new FlowError('FORBIDDEN');
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > NAME_MAX) throw new FlowError('VALIDATION_FAILED', { field: 'name' });
  return name;
}

function parseText(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max)
    throw new FlowError('VALIDATION_FAILED', { field });
  return value;
}

function parseRevision(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1)
    throw new FlowError('VALIDATION_FAILED', { field: 'expectedRevision' });
  return value as number;
}

/** A blank chat flow: trigger → queue the work in the fallback queue picked later. */
export function starterDocument(family: FlowFamily): FlowDocumentV1 {
  return {
    schemaVersion: FLOW_SCHEMA_VERSION,
    family,
    variables: [],
    trigger: { nodeId: 'start', type: 'TRIGGER' },
    nodes: [{ nodeId: 'end', type: 'END', config: {} }],
    edges: [
      { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'end' } },
    ],
    settings: { fallbackNodeId: 'end' },
    layout: { nodes: { start: { x: 0, y: 0 }, end: { x: 0, y: 160 } } },
  };
}

/** The draft must at least be a document of the flow's family; everything else is a diagnostic. */
function parseDocument(value: unknown, family: string): Prisma.InputJsonObject {
  const doc = record(value);
  if (doc.schemaVersion !== FLOW_SCHEMA_VERSION || doc.family !== family)
    throw new FlowError('VALIDATION_FAILED', { field: 'document' });
  const size = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  if (size > 512 * 1024) throw new FlowError('VALIDATION_FAILED', { field: 'document' });
  return doc as Prisma.InputJsonObject;
}

async function audit(
  tx: Tx,
  actor: FlowActor,
  flowId: string,
  action: string,
  detail: Prisma.InputJsonObject,
  versionId: string | null,
  correlationId: string,
) {
  await tx.flowAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      flowId,
      flowVersionId: versionId,
      actorUserId: actor.userId,
      action,
      detail,
      correlationId,
    },
  });
}

async function lockFlow(tx: Tx, tenantId: string, flowId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM flows WHERE tenant_id = ${tenantId}::uuid AND id = ${flowId}::uuid FOR NO KEY UPDATE`);
  if (!rows[0]) throw new FlowError('NOT_FOUND');
  return tx.flow.findFirstOrThrow({ where: { tenantId, id: flowId } });
}

function nameTaken(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    // the only unique key a new or renamed flow can hit is the expression index on its name, which
    // Prisma reports without a target
    error.code === 'P2002'
  );
}

async function entries(tx: Tx, tenantId: string): Promise<FlowEntryView[]> {
  const [widgets, channels] = await Promise.all([
    tx.webchatWidget.findMany({
      where: { tenantId },
      select: { id: true, displayName: true, enabled: true, flowId: true, revision: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    tx.lineChannel.findMany({
      where: { tenantId },
      select: { id: true, displayName: true, enabled: true, flowId: true, revision: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  return [
    ...widgets.map((row) => ({
      kind: 'WEBCHAT_WIDGET' as const,
      id: row.id,
      name: row.displayName,
      enabled: row.enabled,
      flowId: row.flowId,
      revision: row.revision,
    })),
    ...channels.map((row) => ({
      kind: 'LINE_CHANNEL' as const,
      id: row.id,
      name: row.displayName,
      enabled: row.enabled,
      flowId: row.flowId,
      revision: row.revision,
    })),
  ];
}

async function summaries(tx: Tx, tenantId: string, ids?: string[]): Promise<FlowSummaryView[]> {
  const flows = await tx.flow.findMany({
    where: { tenantId, ...(ids ? { id: { in: ids } } : {}) },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  const versions = await tx.flowVersion.findMany({
    where: {
      tenantId,
      flowId: { in: flows.map((f) => f.id) },
      status: { in: ['DRAFT', 'PUBLISHED'] },
    },
    select: { flowId: true, version: true, status: true },
  });
  const bound = await entries(tx, tenantId);
  return flows.map((flow) => ({
    id: flow.id,
    name: flow.name,
    description: flow.description,
    family: flow.family as FlowFamily,
    revision: flow.revision,
    publishedVersion:
      versions.find((v) => v.flowId === flow.id && v.status === 'PUBLISHED')?.version ?? null,
    draftVersion:
      versions.find((v) => v.flowId === flow.id && v.status === 'DRAFT')?.version ?? null,
    updatedAt: flow.updatedAt.toISOString(),
    entries: bound.filter((entry) => entry.flowId === flow.id),
  }));
}

function versionView(row: {
  id: string;
  version: number;
  status: string;
  note: string;
  updatedAt: Date;
  publishedAt: Date | null;
}): FlowVersionView {
  return {
    id: row.id,
    version: row.version,
    status: row.status as FlowVersionView['status'],
    note: row.note,
    updatedAt: row.updatedAt.toISOString(),
    publishedAt: row.publishedAt?.toISOString() ?? null,
  };
}

/**
 * Compiles a document and checks what it references in the tenant: queues must exist and be active,
 * business-hours schedules must exist, be ACTIVE and hold a valid weekly plan.
 */
export async function diagnose(
  tx: Tx,
  tenantId: string,
  document: unknown,
  /** publishing: hold the schedules and prompt files so none changes before this commits */
  lockReferences = false,
): Promise<{ diagnostics: FlowDiagnostic[]; compiled: CompiledFlowV1 | null }> {
  const result = compileFlow(document);
  const diagnostics = [...result.diagnostics];
  if (!result.ok) return { diagnostics, compiled: null };
  const { queueIds, businessHoursIds } = result.compiled.references;
  const queues = queueIds.length
    ? await tx.queue.findMany({
        where: { tenantId, id: { in: [...queueIds] }, isActive: true },
        select: { id: true },
      })
    : [];
  for (const id of queueIds)
    if (!queues.some((queue) => queue.id === id))
      diagnostics.push({
        code: 'CONFIG_INVALID',
        severity: 'error',
        message: `queue ${id} does not exist or is not active`,
        path: `references.queues.${id}`,
      });
  const promptAssetIds = result.compiled.references.promptAssetIds ?? [];
  if (promptAssetIds.length) {
    // publishing holds the files, so none is deleted before this commits (see VoicePrompts.remove)
    const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM prompt_assets
      WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${[...promptAssetIds]}::uuid[])
      ${lockReferences ? Prisma.sql`FOR SHARE` : Prisma.empty}`);
    for (const id of promptAssetIds)
      if (!found.some((asset) => asset.id === id))
        diagnostics.push({
          code: 'CONFIG_INVALID',
          severity: 'error',
          message: `prompt file ${id} does not exist`,
          path: `references.prompts.${id}`,
        });
  }
  if (lockReferences && businessHoursIds.length)
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM business_hours
      WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${[...businessHoursIds]}::uuid[]) FOR SHARE`);
  const schedules = businessHoursIds.length
    ? await tx.businessHours.findMany({
        where: { tenantId, id: { in: [...businessHoursIds] } },
        select: { id: true, status: true, timezone: true, weekly: true },
      })
    : [];
  for (const id of businessHoursIds) {
    const schedule = schedules.find((row) => row.id === id);
    const problems = schedule
      ? validateBusinessHours({ timezone: schedule.timezone, weekly: schedule.weekly })
      : ['missing'];
    if (!schedule || schedule.status !== 'ACTIVE' || problems.length)
      diagnostics.push({
        code: 'CONFIG_INVALID',
        severity: 'error',
        message: `business hours ${id} must exist, be active and valid`,
        path: `references.businessHours.${id}`,
      });
  }
  const blocked = diagnostics.some((d) => d.severity === 'error');
  return { diagnostics, compiled: blocked ? null : result.compiled };
}

export class FlowAuthoring {
  constructor(private readonly database: PrismaClient) {}

  private tenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, tenantId, work);
  }

  async list(actor: FlowActor) {
    return this.tenant(actor.tenantId, async (tx) => {
      const role = await roleOf(tx, actor);
      return { canEdit: role === 'ADMIN', flows: await summaries(tx, actor.tenantId) };
    });
  }

  /** Pickers for the designer: active queues, business-hours schedules and chat entry points. */
  async options(actor: FlowActor) {
    return this.tenant(actor.tenantId, async (tx) => {
      await roleOf(tx, actor);
      const [queues, schedules, bound] = await Promise.all([
        tx.queue.findMany({
          where: { tenantId: actor.tenantId, isActive: true },
          select: { id: true, name: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }),
        tx.businessHours.findMany({
          where: { tenantId: actor.tenantId },
          select: { id: true, name: true, status: true, timezone: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }),
        entries(tx, actor.tenantId),
      ]);
      return { queues, businessHours: schedules, entries: bound };
    });
  }

  async create(actor: FlowActor, body: unknown) {
    const input = record(body);
    const name = parseName(input.name);
    const description = parseText(input.description, 'description', DESCRIPTION_MAX);
    if (input.family !== 'CHAT') throw new FlowError('VALIDATION_FAILED', { field: 'family' });
    const family = input.family as FlowFamily;
    const document =
      input.document === undefined
        ? (starterDocument(family) as unknown as Prisma.InputJsonObject)
        : parseDocument(input.document, family);
    const correlationId = randomUUID();
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await requireAdmin(tx, actor);
        const flow = await tx.flow.create({
          data: {
            tenantId: actor.tenantId,
            name,
            description,
            family,
            createdByUserId: actor.userId,
            updatedByUserId: actor.userId,
          },
        });
        const draft = await tx.flowVersion.create({
          data: {
            tenantId: actor.tenantId,
            flowId: flow.id,
            version: 1,
            status: 'DRAFT',
            document,
            createdByUserId: actor.userId,
            updatedByUserId: actor.userId,
          },
        });
        await audit(tx, actor, flow.id, 'CREATED', { name, family }, draft.id, correlationId);
        return (await summaries(tx, actor.tenantId, [flow.id]))[0]!;
      });
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }

  async detail(actor: FlowActor, flowValue: string) {
    const flowId = flowUuid(flowValue);
    return this.tenant(actor.tenantId, async (tx) => {
      const role = await roleOf(tx, actor);
      const [summary] = await summaries(tx, actor.tenantId, [flowId]);
      if (!summary) throw new FlowError('NOT_FOUND');
      const versions = await tx.flowVersion.findMany({
        where: { tenantId: actor.tenantId, flowId },
        select: {
          id: true,
          version: true,
          status: true,
          note: true,
          updatedAt: true,
          publishedAt: true,
        },
        orderBy: [{ version: 'desc' }],
      });
      return { canEdit: role === 'ADMIN', flow: summary, versions: versions.map(versionView) };
    });
  }

  async version(actor: FlowActor, flowValue: string, versionValue: string) {
    const flowId = flowUuid(flowValue);
    const versionId = flowUuid(versionValue, 'versionId');
    return this.tenant(actor.tenantId, async (tx) => {
      await roleOf(tx, actor);
      const row = await tx.flowVersion.findFirst({
        where: { tenantId: actor.tenantId, flowId, id: versionId },
      });
      if (!row) throw new FlowError('NOT_FOUND');
      const { diagnostics } =
        row.status === 'DRAFT'
          ? await diagnose(tx, actor.tenantId, row.document)
          : { diagnostics: [] as FlowDiagnostic[] };
      return { ...versionView(row), document: row.document, diagnostics };
    });
  }

  /** What the flow did with real work: counts for the period and per step (Admin and Supervisor). */
  async runSummary(actor: FlowActor, flowValue: string, query: Record<string, unknown>) {
    return this.tenant(actor.tenantId, async (tx) => {
      await roleOf(tx, actor);
      return runSummary(tx, actor.tenantId, flowValue, query);
    });
  }

  async runs(actor: FlowActor, flowValue: string, query: Record<string, unknown>) {
    return this.tenant(actor.tenantId, async (tx) => {
      await roleOf(tx, actor);
      return runList(tx, actor.tenantId, flowValue, query);
    });
  }

  /** One run with its path; what the customer typed only for an Admin. */
  async run(actor: FlowActor, flowValue: string, runValue: string) {
    return this.tenant(actor.tenantId, async (tx) => {
      const role = await roleOf(tx, actor);
      return runDetail(tx, actor.tenantId, flowValue, runValue, role === 'ADMIN');
    });
  }

  async update(actor: FlowActor, flowValue: string, body: unknown) {
    const flowId = flowUuid(flowValue);
    const input = record(body);
    const expected = parseRevision(input.expectedRevision);
    const correlationId = randomUUID();
    try {
      return await this.tenant(actor.tenantId, async (tx) => {
        await requireAdmin(tx, actor);
        const flow = await lockFlow(tx, actor.tenantId, flowId);
        if (flow.revision !== expected) throw new FlowError('REVISION_CONFLICT');
        const name = input.name === undefined ? flow.name : parseName(input.name);
        const description =
          input.description === undefined
            ? flow.description
            : parseText(input.description, 'description', DESCRIPTION_MAX);
        await tx.flow.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: flowId } },
          data: {
            name,
            description,
            revision: flow.revision + 1,
            updatedByUserId: actor.userId,
            updatedAt: new Date(),
          },
        });
        await audit(
          tx,
          actor,
          flowId,
          'UPDATED',
          {
            before: { name: flow.name, description: flow.description },
            after: { name, description },
          },
          null,
          correlationId,
        );
        return (await summaries(tx, actor.tenantId, [flowId]))[0]!;
      });
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN', { field: 'name' });
      throw error;
    }
  }

  /** Saves the draft and returns what still blocks publishing. */
  async saveDraft(actor: FlowActor, flowValue: string, body: unknown) {
    const flowId = flowUuid(flowValue);
    const input = record(body);
    const note = input.note === undefined ? undefined : parseText(input.note, 'note', NOTE_MAX);
    return this.tenant(actor.tenantId, async (tx) => {
      await requireAdmin(tx, actor);
      const flow = await lockFlow(tx, actor.tenantId, flowId);
      const document = parseDocument(input.document, flow.family);
      const draft = await tx.flowVersion.findFirst({
        where: { tenantId: actor.tenantId, flowId, status: 'DRAFT' },
      });
      if (!draft) throw new FlowError('NO_DRAFT');
      if (
        input.expectedUpdatedAt !== undefined &&
        input.expectedUpdatedAt !== draft.updatedAt.toISOString()
      )
        throw new FlowError('REVISION_CONFLICT');
      const saved = await tx.flowVersion.update({
        where: { tenantId_id: { tenantId: actor.tenantId, id: draft.id } },
        data: {
          document,
          ...(note !== undefined ? { note } : {}),
          updatedByUserId: actor.userId,
          updatedAt: new Date(),
        },
      });
      await audit(
        tx,
        actor,
        flowId,
        'DRAFT_SAVED',
        { version: saved.version },
        saved.id,
        randomUUID(),
      );
      const { diagnostics } = await diagnose(tx, actor.tenantId, document);
      return { ...versionView(saved), diagnostics };
    });
  }

  /** Starts a draft from a published or archived version (the flow has none yet). */
  async createDraft(actor: FlowActor, flowValue: string, body: unknown) {
    const flowId = flowUuid(flowValue);
    const fromId = flowUuid(record(body).fromVersionId, 'fromVersionId');
    return this.tenant(actor.tenantId, async (tx) => {
      await requireAdmin(tx, actor);
      await lockFlow(tx, actor.tenantId, flowId);
      const existing = await tx.flowVersion.findFirst({
        where: { tenantId: actor.tenantId, flowId, status: 'DRAFT' },
        select: { id: true },
      });
      if (existing) throw new FlowError('DRAFT_EXISTS');
      const from = await tx.flowVersion.findFirst({
        where: { tenantId: actor.tenantId, flowId, id: fromId },
      });
      if (!from) throw new FlowError('NOT_FOUND', { field: 'fromVersionId' });
      const latest = await tx.flowVersion.aggregate({
        where: { tenantId: actor.tenantId, flowId },
        _max: { version: true },
      });
      const draft = await tx.flowVersion.create({
        data: {
          tenantId: actor.tenantId,
          flowId,
          version: (latest._max.version ?? 0) + 1,
          status: 'DRAFT',
          document: from.document as Prisma.InputJsonObject,
          createdByUserId: actor.userId,
          updatedByUserId: actor.userId,
        },
      });
      await audit(
        tx,
        actor,
        flowId,
        'DRAFT_CREATED',
        { version: draft.version, fromVersion: from.version },
        draft.id,
        randomUUID(),
      );
      return versionView(draft);
    });
  }

  async discardDraft(actor: FlowActor, flowValue: string) {
    const flowId = flowUuid(flowValue);
    return this.tenant(actor.tenantId, async (tx) => {
      await requireAdmin(tx, actor);
      await lockFlow(tx, actor.tenantId, flowId);
      const draft = await tx.flowVersion.findFirst({
        where: { tenantId: actor.tenantId, flowId, status: 'DRAFT' },
      });
      if (!draft) throw new FlowError('NO_DRAFT');
      const published = await tx.flowVersion.count({
        where: { tenantId: actor.tenantId, flowId, status: { not: 'DRAFT' } },
      });
      // a flow that was never published keeps its only version: there would be nothing left to open
      if (published === 0) throw new FlowError('NOT_PUBLISHED');
      await tx.flowVersion.delete({
        where: { tenantId_id: { tenantId: actor.tenantId, id: draft.id } },
      });
      await audit(
        tx,
        actor,
        flowId,
        'DRAFT_DISCARDED',
        { version: draft.version },
        null,
        randomUUID(),
      );
      return { discarded: draft.version };
    });
  }

  /**
   * Publishes the draft, or — with `versionId` — publishes an archived version again (rollback).
   * The version that was live is archived; work already in the flow keeps its own version.
   */
  async publish(actor: FlowActor, flowValue: string, body: unknown) {
    const flowId = flowUuid(flowValue);
    const input = record(body);
    const note = input.note === undefined ? undefined : parseText(input.note, 'note', NOTE_MAX);
    const targetId = input.versionId === undefined ? null : flowUuid(input.versionId, 'versionId');
    return this.tenant(actor.tenantId, async (tx) => {
      await requireAdmin(tx, actor);
      const flow = await lockFlow(tx, actor.tenantId, flowId);
      const target = await tx.flowVersion.findFirst({
        where: targetId
          ? { tenantId: actor.tenantId, flowId, id: targetId, status: 'ARCHIVED' }
          : { tenantId: actor.tenantId, flowId, status: 'DRAFT' },
      });
      if (!target) throw new FlowError(targetId ? 'NOT_FOUND' : 'NO_DRAFT');
      // a rollback is checked again: a queue it uses may have been switched off since
      const { diagnostics, compiled } = await diagnose(tx, actor.tenantId, target.document, true);
      if (!compiled) throw new FlowError('NOT_PUBLISHABLE', { diagnostics });
      if (compiled.family !== flow.family) throw new FlowError('FAMILY_MISMATCH');
      const now = new Date();
      const live = await tx.flowVersion.findFirst({
        where: { tenantId: actor.tenantId, flowId, status: 'PUBLISHED' },
        select: { id: true, version: true },
      });
      if (live)
        await tx.flowVersion.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: live.id } },
          data: { status: 'ARCHIVED', updatedAt: now },
        });
      // a rollback keeps what that version ran with when it was first published: runs pinned to it
      // must not see another compilation, and the first publication stays on record (the audit has this one)
      const published = await tx.flowVersion.update({
        where: { tenantId_id: { tenantId: actor.tenantId, id: target.id } },
        data: targetId
          ? { status: 'PUBLISHED', updatedByUserId: actor.userId, updatedAt: now }
          : {
              status: 'PUBLISHED',
              compiled: compiled as unknown as Prisma.InputJsonObject,
              compilerVersion: compiled.compilerVersion,
              publishedAt: now,
              publishedByUserId: actor.userId,
              ...(note !== undefined ? { note } : {}),
              updatedByUserId: actor.userId,
              updatedAt: now,
            },
      });
      await tx.flow.update({
        where: { tenantId_id: { tenantId: actor.tenantId, id: flowId } },
        data: {
          publishedVersionId: published.id,
          revision: flow.revision + 1,
          updatedByUserId: actor.userId,
          updatedAt: now,
        },
      });
      await audit(
        tx,
        actor,
        flowId,
        'PUBLISHED',
        {
          version: published.version,
          previousVersion: live?.version ?? null,
          rollback: targetId !== null,
        },
        published.id,
        randomUUID(),
      );
      return { ...versionView(published), diagnostics };
    });
  }

  /** Binds an entry point to a flow (or unbinds it with `flowId: null`). */
  async bindEntry(actor: FlowActor, kindValue: string, entryValue: string, body: unknown) {
    const kind = FLOW_ENTRY_KINDS.find((k) => k === kindValue);
    if (!kind) throw new FlowError('NOT_FOUND', { field: 'kind' });
    const entryId = flowUuid(entryValue, 'entryId');
    const input = record(body);
    const expected = parseRevision(input.expectedRevision);
    const flowId = input.flowId === null ? null : flowUuid(input.flowId, 'flowId');
    const correlationId = randomUUID();
    return this.tenant(actor.tenantId, async (tx) => {
      await requireAdmin(tx, actor);
      const table = kind === 'WEBCHAT_WIDGET' ? 'webchat_widgets' : 'line_channels';
      const rows = await tx.$queryRaw<{ flow_id: string | null; revision: number }[]>(
        Prisma.sql`SELECT flow_id, revision FROM ${Prisma.raw(table)}
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${entryId}::uuid FOR NO KEY UPDATE`,
      );
      const entry = rows[0];
      if (!entry) throw new FlowError('NOT_FOUND', { field: 'entryId' });
      if (entry.revision !== expected) throw new FlowError('REVISION_CONFLICT');
      if (flowId) {
        const flow = await lockFlow(tx, actor.tenantId, flowId);
        if (flow.family !== 'CHAT') throw new FlowError('FAMILY_MISMATCH');
        if (!flow.publishedVersionId) throw new FlowError('NOT_PUBLISHED');
      }
      const data = {
        flowId,
        revision: entry.revision + 1,
        updatedByUserId: actor.userId,
        updatedAt: new Date(),
      };
      if (kind === 'WEBCHAT_WIDGET')
        await tx.webchatWidget.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: entryId } },
          data,
        });
      else
        await tx.lineChannel.update({
          where: { tenantId_id: { tenantId: actor.tenantId, id: entryId } },
          data,
        });
      const detail = { kind, entryId, before: entry.flow_id, after: flowId };
      if (entry.flow_id && entry.flow_id !== flowId)
        await audit(tx, actor, entry.flow_id, 'ENTRY_UNBOUND', detail, null, correlationId);
      if (flowId && entry.flow_id !== flowId)
        await audit(tx, actor, flowId, 'ENTRY_BOUND', detail, null, correlationId);
      return (await entries(tx, actor.tenantId)).find((e) => e.kind === kind && e.id === entryId)!;
    });
  }
}
