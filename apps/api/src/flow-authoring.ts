/**
 * #1201: flow authoring for the tenant admin (ADR-042 §4, §5, §8).
 *
 * - Only a draft is editable; publishing compiles it, archives the version that was live and moves the
 *   flow's pointer. Running work keeps the version it started with.
 * - Publishing is refused while the compiler reports an error or a referenced queue / business-hours
 *   schedule is missing or not usable. The diagnostics come back to the designer.
 * - An entry point (web chat widget, LINE Official Account, phone number) is bound to a flow, not to a version,
 *   and only to a flow of its family that has a published version. Unbinding (null) brings back the direct-to-queue behaviour.
 * - Admins write; Supervisors read. Every change writes an audit event in the same transaction.
 * - #1372 6e a subflow (kind SUBFLOW) is published like a flow and called by SUBFLOW nodes, never bound to an entry
 *   point. Publishing a flow links it with the published subflows it calls; publishing a subflow is refused while
 *   a published flow that works with today's version would no longer link with the new one.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  FLOW_SCHEMA_VERSION,
  compileFlow,
  linkSubflows,
  validateBusinessHours,
  type CompiledFlowV1,
  type CompiledSubflowContract,
  type DataTableColumn,
  type FlowStepNode,
  type SubflowLoader,
  type FlowDiagnostic,
  type FlowDocumentV1,
  type FlowFamily,
} from '@d-contact/flow-engine';
import { MANAGED_QUEUE_READY } from '@d-contact/router';
import { FlowError, flowUuid } from './flow-errors.js';
import { runDetail, runList, runSummary } from './flow-runs.js';
import { subflowLoader } from './flow-subflows.js';

type Tx = Prisma.TransactionClient;

export interface FlowActor {
  tenantId: string;
  userId: string;
}

export type FlowEntryKind = 'WEBCHAT_WIDGET' | 'LINE_CHANNEL' | 'VOICE_DESTINATION';
export const FLOW_ENTRY_KINDS: readonly FlowEntryKind[] = [
  'WEBCHAT_WIDGET',
  'LINE_CHANNEL',
  'VOICE_DESTINATION',
];
const ENTRY_TABLES: Record<FlowEntryKind, string> = {
  WEBCHAT_WIDGET: 'webchat_widgets',
  LINE_CHANNEL: 'line_channels',
  VOICE_DESTINATION: 'voice_destinations',
};

export interface FlowEntryView {
  kind: FlowEntryKind;
  id: string;
  name: string;
  enabled: boolean;
  flowId: string | null;
  revision: number;
}

export type FlowKind = 'FLOW' | 'SUBFLOW';

export interface FlowSummaryView {
  id: string;
  name: string;
  description: string;
  family: FlowFamily;
  kind: FlowKind;
  /** #1372 6e SUBFLOW: the flows whose draft or published version calls it */
  callers: { id: string; name: string }[];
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

/** A blank flow: the trigger goes straight to the end; the designer adds the rest. */
export function starterDocument(family: FlowFamily, kind: FlowKind = 'FLOW'): FlowDocumentV1 {
  return {
    schemaVersion: FLOW_SCHEMA_VERSION,
    family,
    ...(kind === 'SUBFLOW' ? { kind, contract: { inputs: [], outputs: [] } } : {}),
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

/** The draft must at least be a document of the flow's family and kind; everything else is a diagnostic. */
function parseDocument(value: unknown, family: string, kind: string): Prisma.InputJsonObject {
  const doc = record(value);
  if (
    doc.schemaVersion !== FLOW_SCHEMA_VERSION ||
    doc.family !== family ||
    (doc.kind ?? 'FLOW') !== kind
  )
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
  const [widgets, channels, numbers] = await Promise.all([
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
    // only numbers the managed runtime answers can run a flow
    tx.voiceDestination.findMany({
      where: { tenantId, voiceConfigVersion: 1, entryMode: 'DIRECT_QUEUE' },
      select: { id: true, destination: true, isActive: true, flowId: true, configRevision: true },
      orderBy: [{ destination: 'asc' }, { id: 'asc' }],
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
    ...numbers.map((row) => ({
      kind: 'VOICE_DESTINATION' as const,
      id: row.id,
      name: row.destination,
      enabled: row.isActive,
      flowId: row.flowId,
      revision: row.configRevision,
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
  const callers = await subflowCallers(tx, tenantId);
  return flows.map((flow) => ({
    id: flow.id,
    name: flow.name,
    description: flow.description,
    family: flow.family as FlowFamily,
    kind: flow.kind as FlowKind,
    callers: callers.get(flow.id) ?? [],
    revision: flow.revision,
    publishedVersion:
      versions.find((v) => v.flowId === flow.id && v.status === 'PUBLISHED')?.version ?? null,
    draftVersion:
      versions.find((v) => v.flowId === flow.id && v.status === 'DRAFT')?.version ?? null,
    updatedAt: flow.updatedAt.toISOString(),
    entries: bound.filter((entry) => entry.flowId === flow.id),
  }));
}

/**
 * #1372 6e subflow id → the flows whose draft or published version has a SUBFLOW node calling it. A draft counts:
 * its Admin is about to publish it, and should hear of a change to what it calls
 */
async function subflowCallers(
  tx: Tx,
  tenantId: string,
): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await tx.$queryRaw<{ subflow: string; id: string; name: string }[]>(Prisma.sql`
    SELECT DISTINCT lower(node -> 'config' ->> 'flowId') AS subflow, f.id, f.name
    FROM flow_versions v
    JOIN flows f ON f.tenant_id = v.tenant_id AND f.id = v.flow_id
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(v.document -> 'nodes') = 'array' THEN v.document -> 'nodes' ELSE '[]'::jsonb END
    ) node
    WHERE v.tenant_id = ${tenantId}::uuid AND v.status IN ('DRAFT', 'PUBLISHED')
      AND node ->> 'type' = 'SUBFLOW'
    ORDER BY f.name, f.id`);
  const callers = new Map<string, { id: string; name: string }[]>();
  for (const row of rows) {
    const list = callers.get(row.subflow) ?? [];
    if (!list.some((caller) => caller.id === row.id)) list.push({ id: row.id, name: row.name });
    callers.set(row.subflow, list);
  }
  return callers;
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

/** Queues the managed voice runtime can route a call of a flow to. */
async function voiceQueueIds(tx: Tx, tenantId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT q.id FROM queues q
    JOIN voice_managed_queue_policies p ON p.tenant_id = q.tenant_id AND p.queue_id = q.id
    WHERE q.tenant_id = ${tenantId}::uuid AND q.voice_wrapup_policy = 'VOICE_NOTE_V1' AND ${MANAGED_QUEUE_READY}`);
  return rows.map((row) => row.id);
}

/** Where the steps of a document play which prompt file, and in which language slot. */
function promptUses(document: unknown) {
  const uses: { nodeId: string; path: string; language: string; id: string }[] = [];
  const visit = (value: unknown, nodeId: string, path: string) => {
    for (const [key, item] of Object.entries(record(value))) {
      const at = `${path}.${key}`;
      if (!/^(retryA|timeoutA|a)udio$/.test(key)) {
        visit(item, nodeId, at);
        continue;
      }
      for (const [language, ids] of Object.entries(record(item)))
        if (Array.isArray(ids))
          for (const id of new Set(ids.map((each) => String(each).toLowerCase())))
            uses.push({ nodeId, path: `${at}.${language}`, language, id });
    }
  };
  const { nodes } = record(document);
  for (const node of Array.isArray(nodes) ? nodes.map(record) : [])
    visit(node.config, String(node.nodeId), 'config');
  return uses;
}

/**
 * Compiles a document and checks what it references in the tenant: queues must exist and be active,
 * business-hours schedules must exist, be ACTIVE and hold a valid weekly plan. A voice flow can only use
 * queues the managed voice runtime routes; a prompt file in the slot of another language is a warning.
 */
export async function diagnose(
  tx: Tx,
  tenantId: string,
  document: unknown,
  /** publishing: hold the schedules and prompt files so none changes before this commits */
  lockReferences = false,
  /** #1372 6e the flow of the document, so that a subflow calling it back is found */
  flowId: string = randomUUID(),
): Promise<{ diagnostics: FlowDiagnostic[]; compiled: CompiledFlowV1 | null }> {
  const result = compileFlow(document);
  const diagnostics = [...result.diagnostics];
  if (!result.ok) return { diagnostics, compiled: null };
  const { queueIds, businessHoursIds } = result.compiled.references;
  const voice = result.compiled.family === 'VOICE';
  const queues = !queueIds.length
    ? []
    : voice
      ? (await voiceQueueIds(tx, tenantId)).map((id) => ({ id }))
      : await tx.queue.findMany({
          where: { tenantId, id: { in: [...queueIds] }, isActive: true },
          select: { id: true },
        });
  for (const id of queueIds)
    if (!queues.some((queue) => queue.id === id))
      diagnostics.push({
        code: 'CONFIG_INVALID',
        severity: 'error',
        message: voice
          ? `queue ${id} does not exist or cannot take calls`
          : `queue ${id} does not exist or is not active`,
        path: `references.queues.${id}`,
      });
  // #1331 the participants and endpoints a flow reaches must exist and be switched on
  const participantIds = result.compiled.references.participantIds ?? [];
  if (participantIds.length) {
    const found = await tx.automationParticipant.findMany({
      where: { tenantId, id: { in: [...participantIds] } },
      select: { id: true, enabled: true, kind: true },
    });
    for (const id of participantIds) {
      const participant = found.find((row) => row.id === id);
      if (!participant?.enabled)
        diagnostics.push({
          code: 'CONFIG_INVALID',
          severity: 'error',
          message: participant
            ? `participant ${id} is switched off`
            : `participant ${id} does not exist`,
          path: `references.participants.${id}`,
        });
      // #1365 a voice flow hands its call to a voice bot; a chat flow never dials one
      else if ((participant.kind === 'VOICE_SIP') !== voice)
        diagnostics.push({
          code: 'CONFIG_INVALID',
          severity: 'error',
          message: voice
            ? `participant ${id} is not a voice bot`
            : `participant ${id} is a voice bot and cannot take a chat`,
          path: `references.participants.${id}`,
        });
    }
  }
  const connectionIds = result.compiled.references.connectionIds ?? [];
  if (connectionIds.length) {
    const found = await tx.flowConnection.findMany({
      where: { tenantId, id: { in: [...connectionIds] } },
      select: { id: true, enabled: true },
    });
    for (const id of connectionIds) {
      const connection = found.find((row) => row.id === id);
      if (!connection?.enabled)
        diagnostics.push({
          code: 'CONFIG_INVALID',
          severity: 'error',
          message: connection ? `endpoint ${id} is switched off` : `endpoint ${id} does not exist`,
          path: `references.connections.${id}`,
        });
    }
  }
  const promptAssetIds = result.compiled.references.promptAssetIds ?? [];
  if (promptAssetIds.length) {
    // publishing holds the files, so none is deleted before this commits (see VoicePrompts.remove)
    const found = await tx.$queryRaw<{ id: string; language: string }[]>(Prisma.sql`
      SELECT id, language FROM prompt_assets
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
    for (const use of promptUses(document)) {
      const asset = found.find((row) => row.id === use.id);
      if (asset && asset.language !== use.language)
        diagnostics.push({
          code: 'PROMPT_LANGUAGE',
          severity: 'warning',
          message: `prompt file ${use.id} is not in the language it is used for (${use.language})`,
          nodeId: use.nodeId,
          path: use.path,
        });
    }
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
  // #1372 6f every table looked up must exist, with the columns read in the types of their variables
  const dataTableIds = result.compiled.references.dataTableIds ?? [];
  if (dataTableIds.length) {
    // publishing holds the tables, so none is deleted or loses a column before this commits (FlowDataTables)
    const found = await tx.$queryRaw<{ id: string; columns: DataTableColumn[] }[]>(Prisma.sql`
      SELECT id, columns FROM flow_data_tables
      WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${[...dataTableIds]}::uuid[])
      ${lockReferences ? Prisma.sql`FOR SHARE` : Prisma.empty}`);
    for (const id of dataTableIds)
      if (!found.some((table) => table.id === id))
        diagnostics.push({
          code: 'CONFIG_INVALID',
          severity: 'error',
          message: `data table ${id} does not exist`,
          path: `references.dataTables.${id}`,
        });
    for (const node of Object.values(result.compiled.nodes)) {
      if (node.type !== 'LOOKUP') continue;
      const config = node.config as Extract<FlowStepNode, { type: 'LOOKUP' }>['config'];
      const table = found.find((row) => row.id === config.tableId.toLowerCase());
      if (!table) continue;
      const index = (document as FlowDocumentV1).nodes.findIndex(
        (candidate) => candidate.nodeId === node.nodeId,
      );
      (config.assign ?? []).forEach(({ column, var: target }, i) => {
        const kept = table.columns.find((candidate) => candidate.key === column);
        const type = result.compiled.variables[target]?.type;
        if (!kept || kept.type !== type)
          diagnostics.push({
            code: kept ? 'VARIABLE_TYPE_MISMATCH' : 'CONFIG_INVALID',
            severity: 'error',
            nodeId: node.nodeId,
            message: kept
              ? `column ${column} holds ${kept.type} values but ${target} is ${type}`
              : `data table ${table.id} has no column ${column}`,
            path: `nodes[${index}].config.assign[${i}]`,
          });
      });
    }
  }
  // #1372 6e every subflow called must be published, callable and fit the call
  if (result.compiled.references.subflowIds?.length) {
    const linked = await linkSubflows(
      flowId,
      result.compiled,
      subflowLoader(tx, tenantId, lockReferences),
    );
    if (!linked.ok)
      diagnostics.push({
        code: linked.error === 'SUBFLOW_NOT_CALLABLE' ? 'SUBFLOW_UNAVAILABLE' : linked.error,
        severity: 'error',
        nodeId: linked.nodeId,
        message: `subflow ${linked.flowId}: ${linked.error}${linked.detail ? ` (${linked.detail})` : ''}`,
        path: `references.subflows.${linked.flowId}`,
      });
  }
  const blocked = diagnostics.some((d) => d.severity === 'error');
  return { diagnostics, compiled: blocked ? null : result.compiled };
}

/**
 * #1372 6e publishing a subflow: each published flow that links today must still link with the new version. A flow
 * that does not link today is left alone; its own Admin sees why when they open it
 */
async function callersStillLink(
  tx: Tx,
  tenantId: string,
  subflowId: string,
  candidate: CompiledFlowV1,
): Promise<FlowDiagnostic[]> {
  const callers = await tx.$queryRaw<
    { id: string; name: string; compiled: CompiledFlowV1 }[]
  >(Prisma.sql`
    SELECT f.id, f.name, v.compiled FROM flows f
    JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.id = f.published_version_id
    WHERE f.tenant_id = ${tenantId}::uuid AND f.id <> ${subflowId}::uuid
      AND jsonb_array_length(coalesce(v.compiled -> 'references' -> 'subflowIds', '[]'::jsonb)) > 0
    ORDER BY f.name, f.id`);
  const published = subflowLoader(tx, tenantId, true);
  const withCandidate: SubflowLoader = async (flowId, pinned) =>
    flowId === subflowId && !pinned
      ? { versionId: 'candidate', compiled: candidate }
      : published(flowId, pinned);
  const diagnostics: FlowDiagnostic[] = [];
  for (const caller of callers) {
    const after = await linkSubflows(caller.id, caller.compiled, withCandidate);
    if (after.ok) continue;
    const before = await linkSubflows(caller.id, caller.compiled, published);
    if (!before.ok) continue;
    diagnostics.push({
      code: after.error === 'SUBFLOW_NOT_CALLABLE' ? 'SUBFLOW_UNAVAILABLE' : after.error,
      severity: 'error',
      message: `flow "${caller.name}" would stop working: ${after.error}${after.detail ? ` (${after.detail})` : ''}`,
      path: `callers.${caller.id}`,
    });
  }
  return diagnostics;
}

/** The database checks the Admin, the flow and the revision again (dc_voice_routing_update_guard). */
async function bindNumber(tx: Tx, actor: FlowActor, id: string, flowId: string | null) {
  // running calls hold this lock for moments at a time; a waiting request would hold them up, so ask again instead
  for (let attempt = 1; ; attempt += 1) {
    const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended('dc:v1:voice-config:' || ${actor.tenantId}::uuid::text, 0)) AS locked`;
    if (lock?.locked) break;
    if (attempt === 15) throw new FlowError('CONFIG_BUSY');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await tx.$executeRaw`SELECT set_config('app.flow_binding_actor', ${actor.userId}, true)`;
  try {
    await tx.$executeRaw`
      UPDATE voice_destinations SET flow_id = ${flowId}::uuid, config_revision = config_revision + 1, updated_at = now()
      WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid`;
  } catch (error) {
    if (error instanceof Error && error.message.includes('CONFIG_BUSY'))
      throw new FlowError('CONFIG_BUSY');
    throw error;
  }
}

/**
 * #1372 6e two subflows that call each other published at once may wait on each other's rows; Postgres ends one,
 * and the Admin is asked to try again instead of seeing a server error
 */
function busyOnDeadlock(error: unknown): never {
  if (error instanceof Error && /40P01|deadlock detected/.test(error.message))
    throw new FlowError('CONFIG_BUSY');
  throw error;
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

  /** Pickers for the designer: active queues (`voice` = can take calls of a flow), schedules and entry points. */
  async options(actor: FlowActor) {
    return this.tenant(actor.tenantId, async (tx) => {
      await roleOf(tx, actor);
      const [queues, voiceQueues, schedules, bound, participants, connections, subflows, tables] =
        await Promise.all([
          tx.queue.findMany({
            where: { tenantId: actor.tenantId, isActive: true },
            select: { id: true, name: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
          }),
          voiceQueueIds(tx, actor.tenantId),
          tx.businessHours.findMany({
            where: { tenantId: actor.tenantId },
            select: { id: true, name: true, status: true, timezone: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
          }),
          entries(tx, actor.tenantId),
          // #1331 who a BOT step hands the chat to, and where an API step calls; a practice bot's script
          // comes along so the Designer's trial can answer like it
          tx.automationParticipant.findMany({
            where: { tenantId: actor.tenantId },
            select: {
              id: true,
              name: true,
              kind: true,
              enabled: true,
              script: true,
              connectionId: true,
            },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
          }),
          tx.flowConnection.findMany({
            where: { tenantId: actor.tenantId },
            select: { id: true, name: true, enabled: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
          }),
          // #1372 6e what a SUBFLOW step may call, with what each takes and gives back
          tx.$queryRaw<
            {
              id: string;
              name: string;
              family: FlowFamily;
              contract: CompiledSubflowContract | null;
            }[]
          >(Prisma.sql`
          SELECT f.id, f.name, f.family, v.compiled -> 'contract' AS contract FROM flows f
          JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.id = f.published_version_id
          WHERE f.tenant_id = ${actor.tenantId}::uuid AND f.kind = 'SUBFLOW'
          ORDER BY f.name, f.id`),
          // #1372 6f what a LOOKUP step may read, with its columns
          tx.$queryRaw<{ id: string; name: string; columns: DataTableColumn[] }[]>(Prisma.sql`
          SELECT id, name, columns FROM flow_data_tables
          WHERE tenant_id = ${actor.tenantId}::uuid ORDER BY name, id`),
        ]);
      return {
        queues: queues.map((queue) => ({ ...queue, voice: voiceQueues.includes(queue.id) })),
        businessHours: schedules,
        entries: bound,
        participants: participants.map((participant) => ({
          id: participant.id,
          name: participant.name,
          kind: participant.kind,
          enabled: participant.enabled,
          // an outside bot is reached only while its endpoint is on; the endpoint itself stays private
          usable:
            participant.enabled &&
            (participant.kind === 'SIMULATOR' ||
              connections.some(
                (connection) => connection.id === participant.connectionId && connection.enabled,
              )),
          script: participant.kind === 'SIMULATOR' ? participant.script : null,
        })),
        connections,
        subflows: subflows.map((subflow) => ({
          ...subflow,
          contract: subflow.contract ?? { inputs: [], outputs: [] },
        })),
        dataTables: tables,
      };
    });
  }

  async create(actor: FlowActor, body: unknown) {
    const input = record(body);
    const name = parseName(input.name);
    const description = parseText(input.description, 'description', DESCRIPTION_MAX);
    if (input.family !== 'CHAT' && input.family !== 'VOICE')
      throw new FlowError('VALIDATION_FAILED', { field: 'family' });
    const family: FlowFamily = input.family;
    if (input.kind !== undefined && input.kind !== 'FLOW' && input.kind !== 'SUBFLOW')
      throw new FlowError('VALIDATION_FAILED', { field: 'kind' });
    const kind: FlowKind = input.kind ?? 'FLOW';
    const document =
      input.document === undefined
        ? (starterDocument(family, kind) as unknown as Prisma.InputJsonObject)
        : parseDocument(input.document, family, kind);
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
            kind,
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
        await audit(tx, actor, flow.id, 'CREATED', { name, family, kind }, draft.id, correlationId);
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
          ? await diagnose(tx, actor.tenantId, row.document, false, flowId)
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
      const document = parseDocument(input.document, flow.family, flow.kind);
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
      const { diagnostics } = await diagnose(tx, actor.tenantId, document, false, flowId);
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
      const { diagnostics, compiled } = await diagnose(
        tx,
        actor.tenantId,
        target.document,
        true,
        flowId,
      );
      if (!compiled) throw new FlowError('NOT_PUBLISHABLE', { diagnostics });
      if (compiled.family !== flow.family) throw new FlowError('FAMILY_MISMATCH');
      if ((compiled.kind ?? 'FLOW') !== flow.kind)
        throw new FlowError('VALIDATION_FAILED', { field: 'document' });
      if (flow.kind === 'SUBFLOW') {
        const broken = await callersStillLink(tx, actor.tenantId, flowId, compiled);
        if (broken.length)
          throw new FlowError('NOT_PUBLISHABLE', { diagnostics: [...diagnostics, ...broken] });
      }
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
    }).catch(busyOnDeadlock);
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
      const voice = kind === 'VOICE_DESTINATION';
      const revision = Prisma.raw(voice ? 'config_revision' : 'revision');
      const rows = await tx.$queryRaw<{ flow_id: string | null; revision: number }[]>(
        Prisma.sql`SELECT flow_id, ${revision} AS revision FROM ${Prisma.raw(ENTRY_TABLES[kind])}
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${entryId}::uuid
            ${voice ? Prisma.sql`AND voice_config_version = 1 AND entry_mode = 'DIRECT_QUEUE'` : Prisma.empty}
          FOR NO KEY UPDATE`,
      );
      const entry = rows[0];
      if (!entry) throw new FlowError('NOT_FOUND', { field: 'entryId' });
      if (entry.revision !== expected) throw new FlowError('REVISION_CONFLICT');
      if (flowId) {
        const flow = await lockFlow(tx, actor.tenantId, flowId);
        if (flow.family !== (voice ? 'VOICE' : 'CHAT')) throw new FlowError('FAMILY_MISMATCH');
        if (flow.kind !== 'FLOW') throw new FlowError('SUBFLOW_NOT_BINDABLE');
        if (!flow.publishedVersionId) throw new FlowError('NOT_PUBLISHED');
      }
      const data = {
        flowId,
        revision: entry.revision + 1,
        updatedByUserId: actor.userId,
        updatedAt: new Date(),
      };
      // the database refuses a change that changes nothing about the flow: nothing to do
      if (voice && entry.flow_id === flowId)
        return (await entries(tx, actor.tenantId)).find((e) => e.id === entryId)!;
      if (voice) await bindNumber(tx, actor, entryId, flowId);
      else if (kind === 'WEBCHAT_WIDGET')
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
