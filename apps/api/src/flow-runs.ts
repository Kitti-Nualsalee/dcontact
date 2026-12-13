/**
 * #1201 round 2: what a flow did with real work (ADR-042 §5.11, §5.12), read from `flow_runs`.
 *
 * - Runs are kept 30 days after they end, so the summary reaches back at most 30 days.
 * - Counts per step come from each run's trace (the last 200 entries of a run); a step counts a run once.
 * - Values in the trace are already masked when the variable is sensitive. Only an Admin gets values back;
 *   a Supervisor sees the path without what the customer typed.
 */
import { Prisma } from '@d-contact/db';
import type { FlowRunState, FlowTraceEntry } from '@d-contact/flow-engine';
import { FlowError, flowUuid } from './flow-errors.js';

type Tx = Prisma.TransactionClient;

export const RUN_DAYS_DEFAULT = 7;
export const RUN_DAYS_MAX = 30;
export const RUN_PAGE_SIZE = 25;

export type FlowRunOutcomeKind = 'QUEUED' | 'ENDED' | 'ABANDONED' | 'FAILED';
const OUTCOMES: readonly FlowRunOutcomeKind[] = ['QUEUED', 'ENDED', 'ABANDONED', 'FAILED'];

export interface FlowRunSummaryView {
  days: number;
  since: string;
  versionId: string | null;
  total: number;
  inProgress: number;
  outcomes: Record<FlowRunOutcomeKind, number>;
  /** runs that passed each step, and how many left it by each port */
  steps: { nodeId: string; runs: number; ports: Record<string, number> }[];
  /** where runs stopped: the step a customer left at, or the step that failed */
  stoppedAt: { nodeId: string; outcome: 'ABANDONED' | 'FAILED'; runs: number }[];
}

export interface FlowRunItemView {
  id: string;
  versionId: string;
  version: number;
  entryKind: string;
  entryId: string;
  status: string;
  outcome: FlowRunOutcomeKind | null;
  /** the step the run ended at or is waiting in */
  nodeId: string | null;
  failureReason: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface FlowRunDetailView extends FlowRunItemView {
  trace: FlowTraceEntry[];
  traceDropped: number;
  valuesHidden: boolean;
}

function parseDays(value: unknown): number {
  if (value === undefined || value === null || value === '') return RUN_DAYS_DEFAULT;
  const days = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > RUN_DAYS_MAX)
    throw new FlowError('VALIDATION_FAILED', { field: 'days' });
  return days as number;
}

function parseOptionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new FlowError('VALIDATION_FAILED', { field });
  try {
    return flowUuid(value, field);
  } catch {
    throw new FlowError('VALIDATION_FAILED', { field });
  }
}

function parseOutcome(value: unknown): FlowRunOutcomeKind | 'IN_PROGRESS' | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'IN_PROGRESS' || OUTCOMES.includes(value as FlowRunOutcomeKind))
    return value as FlowRunOutcomeKind | 'IN_PROGRESS';
  throw new FlowError('VALIDATION_FAILED', { field: 'outcome' });
}

/** `<created_at ISO>_<id>` of the last row of the previous page */
function parseCursor(value: unknown): { at: string; id: string } | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new FlowError('VALIDATION_FAILED', { field: 'cursor' });
  const [at, id] = value.split('_');
  if (!at || !id || Number.isNaN(Date.parse(at)))
    throw new FlowError('VALIDATION_FAILED', { field: 'cursor' });
  return { at: new Date(at).toISOString(), id: parseOptionalUuid(id, 'cursor')! };
}

async function requireFlow(tx: Tx, tenantId: string, flowId: string): Promise<void> {
  const flow = await tx.flow.findFirst({ where: { tenantId, id: flowId }, select: { id: true } });
  if (!flow) throw new FlowError('NOT_FOUND');
}

async function requireVersion(
  tx: Tx,
  tenantId: string,
  flowId: string,
  versionId: string | null,
): Promise<void> {
  if (!versionId) return;
  const found = await tx.flowVersion.findFirst({
    where: { tenantId, flowId, id: versionId },
    select: { id: true },
  });
  if (!found) throw new FlowError('NOT_FOUND', { field: 'versionId' });
}

export async function runSummary(
  tx: Tx,
  tenantId: string,
  flowValue: string,
  query: Record<string, unknown>,
  now = new Date(),
): Promise<FlowRunSummaryView> {
  const flowId = flowUuid(flowValue);
  const days = parseDays(query.days);
  const versionId = parseOptionalUuid(query.versionId, 'versionId');
  await requireFlow(tx, tenantId, flowId);
  await requireVersion(tx, tenantId, flowId, versionId);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const version = versionId ? Prisma.sql`AND flow_version_id = ${versionId}::uuid` : Prisma.empty;
  const scope = Prisma.sql`tenant_id = ${tenantId}::uuid AND flow_id = ${flowId}::uuid
    AND created_at >= ${since}::timestamptz ${version}`;

  const [counts] = await tx.$queryRaw<
    {
      total: number;
      in_progress: number;
      queued: number;
      ended: number;
      abandoned: number;
      failed: number;
    }[]
  >(Prisma.sql`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE outcome IS NULL)::int AS in_progress,
      count(*) FILTER (WHERE outcome = 'QUEUED')::int AS queued,
      count(*) FILTER (WHERE outcome = 'ENDED')::int AS ended,
      count(*) FILTER (WHERE outcome = 'ABANDONED')::int AS abandoned,
      count(*) FILTER (WHERE outcome = 'FAILED')::int AS failed
    FROM flow_runs WHERE ${scope}`);

  const visits = await tx.$queryRaw<{ node_id: string; runs: number }[]>(Prisma.sql`
    SELECT entry->>'nodeId' AS node_id, count(DISTINCT r.id)::int AS runs
    FROM flow_runs r CROSS JOIN LATERAL jsonb_array_elements(r.state->'trace') AS entry
    WHERE ${scope} AND entry->>'type' <> 'EVENT'
    GROUP BY 1`);
  const exits = await tx.$queryRaw<{ node_id: string; port: string; taken: number }[]>(Prisma.sql`
    SELECT entry->>'nodeId' AS node_id, entry->>'port' AS port, count(*)::int AS taken
    FROM flow_runs r CROSS JOIN LATERAL jsonb_array_elements(r.state->'trace') AS entry
    WHERE ${scope} AND entry->>'port' IS NOT NULL
    GROUP BY 1, 2`);
  const stopped = await tx.$queryRaw<
    { node_id: string; outcome: 'ABANDONED' | 'FAILED'; runs: number }[]
  >(Prisma.sql`
    SELECT state->'outcome'->>'nodeId' AS node_id, outcome, count(*)::int AS runs
    FROM flow_runs
    WHERE ${scope} AND outcome IN ('ABANDONED', 'FAILED')
      AND state->'outcome'->>'nodeId' IS NOT NULL
    GROUP BY 1, 2
    ORDER BY runs DESC, node_id
    LIMIT 50`);

  const steps = new Map<string, { nodeId: string; runs: number; ports: Record<string, number> }>();
  for (const row of visits)
    steps.set(row.node_id, { nodeId: row.node_id, runs: row.runs, ports: {} });
  for (const row of exits) {
    const step = steps.get(row.node_id) ?? { nodeId: row.node_id, runs: 0, ports: {} };
    step.ports[row.port] = row.taken;
    steps.set(row.node_id, step);
  }
  const c = counts ?? { total: 0, in_progress: 0, queued: 0, ended: 0, abandoned: 0, failed: 0 };
  return {
    days,
    since,
    versionId,
    total: c.total,
    inProgress: c.in_progress,
    outcomes: { QUEUED: c.queued, ENDED: c.ended, ABANDONED: c.abandoned, FAILED: c.failed },
    steps: [...steps.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    stoppedAt: stopped.map((row) => ({
      nodeId: row.node_id,
      outcome: row.outcome,
      runs: row.runs,
    })),
  };
}

interface RunRow {
  id: string;
  flow_version_id: string;
  version: number;
  entry_kind: string;
  entry_id: string;
  status: string;
  outcome: FlowRunOutcomeKind | null;
  state: FlowRunState;
  created_at: Date;
  ended_at: Date | null;
}

function itemView(row: RunRow): FlowRunItemView {
  const outcome = row.state.outcome;
  return {
    id: row.id,
    versionId: row.flow_version_id,
    version: row.version,
    entryKind: row.entry_kind,
    entryId: row.entry_id,
    status: row.status,
    outcome: row.outcome,
    nodeId: outcome ? outcome.nodeId : (row.state.nodeId ?? null),
    failureReason: outcome?.kind === 'FAILED' ? outcome.reason : null,
    startedAt: row.created_at.toISOString(),
    endedAt: row.ended_at ? row.ended_at.toISOString() : null,
  };
}

const ROW_COLUMNS = Prisma.sql`r.id, r.flow_version_id, v.version, r.entry_kind, r.entry_id, r.status,
  r.outcome, r.state, r.created_at, r.ended_at`;

export async function runList(
  tx: Tx,
  tenantId: string,
  flowValue: string,
  query: Record<string, unknown>,
  now = new Date(),
): Promise<{ items: FlowRunItemView[]; nextCursor: string | null }> {
  const flowId = flowUuid(flowValue);
  const days = parseDays(query.days);
  const versionId = parseOptionalUuid(query.versionId, 'versionId');
  const outcome = parseOutcome(query.outcome);
  const cursor = parseCursor(query.cursor);
  await requireFlow(tx, tenantId, flowId);
  await requireVersion(tx, tenantId, flowId, versionId);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const filters = [
    versionId ? Prisma.sql`AND r.flow_version_id = ${versionId}::uuid` : Prisma.empty,
    outcome === 'IN_PROGRESS'
      ? Prisma.sql`AND r.outcome IS NULL`
      : outcome
        ? Prisma.sql`AND r.outcome = ${outcome}`
        : Prisma.empty,
    cursor
      ? Prisma.sql`AND (r.created_at, r.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : Prisma.empty,
  ];
  const rows = await tx.$queryRaw<RunRow[]>(Prisma.sql`
    SELECT ${ROW_COLUMNS}
    FROM flow_runs r
    JOIN flow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.flow_version_id
    WHERE r.tenant_id = ${tenantId}::uuid AND r.flow_id = ${flowId}::uuid
      AND r.created_at >= ${since}::timestamptz
      ${Prisma.join(filters, ' ')}
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${RUN_PAGE_SIZE + 1}`);
  const page = rows.slice(0, RUN_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    items: page.map(itemView),
    nextCursor:
      rows.length > RUN_PAGE_SIZE && last ? `${last.created_at.toISOString()}_${last.id}` : null,
  };
}

function hideValue(entry: FlowTraceEntry): FlowTraceEntry {
  if (entry.value === undefined) return entry;
  const { value: _value, ...rest } = entry;
  return rest;
}

export async function runDetail(
  tx: Tx,
  tenantId: string,
  flowValue: string,
  runValue: string,
  showValues: boolean,
): Promise<FlowRunDetailView> {
  const flowId = flowUuid(flowValue);
  const runId = flowUuid(runValue, 'runId');
  const [row] = await tx.$queryRaw<RunRow[]>(Prisma.sql`
    SELECT ${ROW_COLUMNS}
    FROM flow_runs r
    JOIN flow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.flow_version_id
    WHERE r.tenant_id = ${tenantId}::uuid AND r.flow_id = ${flowId}::uuid AND r.id = ${runId}::uuid`);
  if (!row) throw new FlowError('NOT_FOUND');
  const trace = (row.state.trace ?? []) as FlowTraceEntry[];
  return {
    ...itemView(row),
    trace: showValues ? trace : trace.map(hideValue),
    traceDropped: row.state.traceDropped ?? 0,
    valuesHidden: !showValues && trace.some((entry) => entry.value !== undefined),
  };
}
