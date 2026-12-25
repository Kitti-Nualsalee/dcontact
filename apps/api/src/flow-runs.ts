/**
 * #1201 round 2: what a flow did with real work (ADR-042 §5.11, §5.12), read from `flow_runs`.
 *
 * - Runs are kept 30 days after they end, so the summary reaches back at most 30 days.
 * - Counts per step come from each run's trace (the last 200 entries of a run); every count is of runs,
 *   so a run that loops through a step counts once for it and once for each port it took.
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

/** #1372 6d TRANSFERRED: the caller was joined to an outside number */
export type FlowRunOutcomeKind = 'QUEUED' | 'ENDED' | 'TRANSFERRED' | 'ABANDONED' | 'FAILED';
const OUTCOMES: readonly FlowRunOutcomeKind[] = [
  'QUEUED',
  'ENDED',
  'TRANSFERRED',
  'ABANDONED',
  'FAILED',
];

export interface FlowRunSummaryView {
  days: number;
  since: string;
  versionId: string | null;
  total: number;
  inProgress: number;
  outcomes: Record<FlowRunOutcomeKind, number>;
  /** runs that passed each step, and how many left it by each port */
  /**
   * runs that passed each step, how many left it by each port, and how many failed in it (a failing step
   * may leave no port: the flow went on to its fallback)
   */
  steps: { nodeId: string; runs: number; ports: Record<string, number>; failures: number }[];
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
  /** #1372 6e names of the subflows the trace went through (`FlowTraceEntry.flowId`) */
  subflows: { id: string; name: string }[];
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

const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** `<created_at ISO>_<id>` of the last row of the previous page */
function parseCursor(value: unknown): { at: string; id: string } | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new FlowError('VALIDATION_FAILED', { field: 'cursor' });
  const parts = value.split('_');
  const [at, id] = parts;
  if (parts.length !== 2 || !at || !id || !CURSOR_TIME.test(at))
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
      transferred: number;
      abandoned: number;
      failed: number;
    }[]
  >(Prisma.sql`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE outcome IS NULL)::int AS in_progress,
      count(*) FILTER (WHERE outcome = 'QUEUED')::int AS queued,
      count(*) FILTER (WHERE outcome = 'ENDED')::int AS ended,
      count(*) FILTER (WHERE outcome = 'TRANSFERRED')::int AS transferred,
      count(*) FILTER (WHERE outcome = 'ABANDONED')::int AS abandoned,
      count(*) FILTER (WHERE outcome = 'FAILED')::int AS failed
    FROM flow_runs WHERE ${scope}`);

  // a summary over a busy month reads many traces: give up rather than hold the connection
  await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '15s'`);
  // one pass over the traces: '' marks a visit, '!failed' a failure, anything else is a port id
  const marks = await tx.$queryRaw<{ node_id: string; mark: string; runs: number }[]>(Prisma.sql`
    SELECT e.node_id, e.mark, count(DISTINCT e.id)::int AS runs
    FROM (
      SELECT r.id, entry->>'nodeId' AS node_id, m.mark
      FROM flow_runs r
      CROSS JOIN LATERAL jsonb_array_elements(r.state->'trace') AS entry
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN entry->>'type' <> 'EVENT' THEN '' END),
        (entry->>'port'),
        (CASE WHEN entry->>'type' = 'EVENT' AND entry->>'note' LIKE 'failed:%' THEN '!failed' END)
      ) AS m(mark)
      WHERE ${scope} AND m.mark IS NOT NULL
    ) e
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

  type Step = FlowRunSummaryView['steps'][number];
  const steps = new Map<string, Step>();
  const stepOf = (nodeId: string) => {
    const step = steps.get(nodeId) ?? { nodeId, runs: 0, ports: {}, failures: 0 };
    steps.set(nodeId, step);
    return step;
  };
  for (const row of marks) {
    const step = stepOf(row.node_id);
    if (row.mark === '') step.runs = row.runs;
    else if (row.mark === '!failed') step.failures = row.runs;
    else step.ports[row.mark] = row.runs;
  }
  // a run the host released (flows switched off) failed where it stood, with no trace entry for it
  for (const row of stopped) if (row.outcome === 'FAILED') stepOf(row.node_id);
  const c = counts ?? {
    total: 0,
    in_progress: 0,
    queued: 0,
    ended: 0,
    transferred: 0,
    abandoned: 0,
    failed: 0,
  };
  return {
    days,
    since,
    versionId,
    total: c.total,
    inProgress: c.in_progress,
    outcomes: {
      QUEUED: c.queued,
      ENDED: c.ended,
      TRANSFERRED: c.transferred,
      ABANDONED: c.abandoned,
      FAILED: c.failed,
    },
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
  /** only the parts of the run state the query selected */
  state: Partial<Pick<FlowRunState, 'outcome' | 'nodeId' | 'trace' | 'traceDropped'>>;
  created_at: Date;
  ended_at: Date | null;
}

function itemView(row: RunRow): FlowRunItemView {
  const outcome = row.state.outcome ?? null;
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
  r.outcome, r.created_at, r.ended_at`;
/** what a list row needs of the run state; variables and the trace stay in the database */
const LIST_STATE = Prisma.sql`jsonb_build_object('outcome', r.state->'outcome', 'nodeId', r.state->'nodeId')`;
const DETAIL_STATE = Prisma.sql`jsonb_build_object('outcome', r.state->'outcome', 'nodeId', r.state->'nodeId',
  'trace', r.state->'trace', 'traceDropped', r.state->'traceDropped')`;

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
    SELECT ${ROW_COLUMNS}, ${LIST_STATE} AS state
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

/** For a Supervisor: the path only, field by field, so a field added to the trace later stays out. */
function pathOnly(entry: FlowTraceEntry): FlowTraceEntry {
  return {
    at: entry.at,
    nodeId: entry.nodeId,
    type: entry.type,
    ...(entry.port !== undefined ? { port: entry.port } : {}),
    ...(entry.note !== undefined ? { note: entry.note } : {}),
    ...(entry.flowId !== undefined ? { flowId: entry.flowId } : {}),
  };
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
    SELECT ${ROW_COLUMNS}, ${DETAIL_STATE} AS state
    FROM flow_runs r
    JOIN flow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.flow_version_id
    WHERE r.tenant_id = ${tenantId}::uuid AND r.flow_id = ${flowId}::uuid AND r.id = ${runId}::uuid`);
  if (!row) throw new FlowError('NOT_FOUND');
  const trace = (row.state.trace ?? []) as FlowTraceEntry[];
  const subflowIds = [
    ...new Set(trace.map((entry) => entry.flowId).filter((id): id is string => !!id)),
  ];
  const subflows = subflowIds.length
    ? await tx.flow.findMany({
        where: { tenantId, id: { in: subflowIds } },
        select: { id: true, name: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      })
    : [];
  return {
    ...itemView(row),
    trace: showValues ? trace : trace.map(pathOnly),
    traceDropped: row.state.traceDropped ?? 0,
    valuesHidden: !showValues && trace.some((entry) => entry.value !== undefined),
    subflows,
  };
}
