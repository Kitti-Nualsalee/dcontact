/**
 * #1372 6f data tables a tenant keeps for its flows: a LOOKUP step finds the row of a key and copies columns of it
 * into variables. A table is small (FLOW_LIMITS.dataTable*) and kept whole in one row, so the hosts load it whole.
 *
 * An Admin changes them, a Supervisor reads them (as flows). A table a published flow uses is not deleted, and a column
 * such a flow reads keeps its type. Changes are audited without the rows.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import {
  FLOW_LIMITS,
  dataTableKey,
  type CompiledFlowV1,
  type DataTableColumn,
  type DataTableColumnType,
  type FlowScalar,
  type FlowStepNode,
} from '@d-contact/flow-engine';
import { FlowError, flowUuid } from './flow-errors.js';

type Tx = Prisma.TransactionClient;

export interface DataTableActor {
  tenantId: string;
  userId: string;
}

export interface DataTableSummary {
  id: string;
  name: string;
  description: string;
  columns: DataTableColumn[];
  rowCount: number;
  revision: number;
  updatedAt: string;
  /** published flows that look it up */
  usedBy: { id: string; name: string }[];
}

export interface DataTableDetail extends DataTableSummary {
  /** [key, value...] in the order of `columns` */
  rows: FlowScalar[][];
}

const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;
const LABEL_MAX = 80;
const COLUMN_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/;
const TYPES: readonly DataTableColumnType[] = ['string', 'number', 'boolean'];

const invalid = (field: string) => new FlowError('VALIDATION_FAILED', { field });

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.normalize('NFC').trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!name || [...name].length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name))
    throw invalid('name');
  return name;
}

function parseDescription(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || [...value].length > DESCRIPTION_MAX)
    throw invalid('description');
  return value.normalize('NFC').trim();
}

export function parseColumns(value: unknown): DataTableColumn[] {
  if (!Array.isArray(value) || value.length > FLOW_LIMITS.dataTableColumns)
    throw invalid('columns');
  const keys = new Set<string>();
  return value.map((item, i) => {
    const column = record(item);
    const key = column.key;
    if (typeof key !== 'string' || !COLUMN_KEY.test(key) || key === 'key' || keys.has(key))
      throw invalid(`columns.${i}.key`);
    keys.add(key);
    if (!TYPES.includes(column.type as DataTableColumnType)) throw invalid(`columns.${i}.type`);
    const label = column.label === undefined ? '' : column.label;
    // eslint-disable-next-line no-control-regex
    if (
      typeof label !== 'string' ||
      [...label].length > LABEL_MAX ||
      /[\u0000-\u001f\u007f]/.test(label)
    )
      throw invalid(`columns.${i}.label`);
    return {
      key,
      type: column.type as DataTableColumnType,
      ...(label.trim() ? { label: label.normalize('NFC').trim() } : {}),
    };
  });
}

function parseValue(value: unknown, type: DataTableColumnType, field: string): FlowScalar {
  if (value === null || value === undefined || value === '') return null;
  if (type === 'string') {
    if (typeof value !== 'string' || [...value].length > FLOW_LIMITS.dataTableValueLength)
      throw invalid(field);
    return value.normalize('NFC');
  }
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(field);
    return value;
  }
  if (typeof value !== 'boolean') throw invalid(field);
  return value;
}

/** rows as [key, value...]; a key is unique as a LOOKUP compares keys (`dataTableKey`) */
export function parseRows(value: unknown, columns: readonly DataTableColumn[]): FlowScalar[][] {
  if (!Array.isArray(value) || value.length > FLOW_LIMITS.dataTableRows) throw invalid('rows');
  const keys = new Set<string>();
  const rows = value.map((item, i) => {
    if (!Array.isArray(item) || item.length !== columns.length + 1) throw invalid(`rows.${i}`);
    const key = item[0];
    if (
      typeof key !== 'string' ||
      !dataTableKey(key) ||
      [...key].length > FLOW_LIMITS.dataTableValueLength ||
      keys.has(dataTableKey(key))
    )
      throw invalid(`rows.${i}.key`);
    keys.add(dataTableKey(key));
    return [
      key.normalize('NFC').trim(),
      ...columns.map((column, c) =>
        parseValue(item[c + 1], column.type, `rows.${i}.${column.key}`),
      ),
    ];
  });
  // what a host loads whole for each lookup stays small
  if (Buffer.byteLength(JSON.stringify(rows)) > FLOW_LIMITS.dataTableBytes)
    throw invalid('rows.size');
  return rows;
}

async function roleOf(tx: Tx, actor: DataTableActor): Promise<'ADMIN' | 'SUPERVISOR'> {
  const user = await tx.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, isActive: true },
    select: { role: true },
  });
  if (user?.role !== 'ADMIN' && user?.role !== 'SUPERVISOR') throw new FlowError('FORBIDDEN');
  return user.role;
}

async function requireAdmin(tx: Tx, actor: DataTableActor): Promise<void> {
  if ((await roleOf(tx, actor)) !== 'ADMIN') throw new FlowError('FORBIDDEN');
}

interface TableRow {
  id: string;
  name: string;
  description: string;
  columns: DataTableColumn[];
  rows: FlowScalar[][];
  row_count: number;
  revision: number;
  updated_at: Date;
}

interface UsageEntry {
  flows: { id: string; name: string }[];
  reads: Map<string, Set<string>>;
}

/** the published flows that look each table up, and the columns they read with the types of their variables */
async function usage(tx: Tx, tenantId: string, tableId?: string) {
  const rows = await tx.$queryRaw<{ id: string; name: string; compiled: CompiledFlowV1 }[]>(
    Prisma.sql`
    SELECT f.id, f.name, v.compiled FROM flows f
    JOIN flow_versions v ON v.tenant_id = f.tenant_id AND v.id = f.published_version_id
    WHERE f.tenant_id = ${tenantId}::uuid AND v.compiled -> 'references' -> 'dataTableIds' IS NOT NULL
      ${tableId ? Prisma.sql`AND v.compiled -> 'references' -> 'dataTableIds' ? ${tableId}` : Prisma.empty}
    ORDER BY f.name, f.id`,
  );
  const used = new Map<string, UsageEntry>();
  for (const flow of rows)
    for (const id of flow.compiled.references.dataTableIds ?? []) {
      const entry: UsageEntry = used.get(id) ?? { flows: [], reads: new Map() };
      entry.flows.push({ id: flow.id, name: flow.name });
      for (const node of Object.values(flow.compiled.nodes)) {
        if (node.type !== 'LOOKUP') continue;
        const config = node.config as Extract<FlowStepNode, { type: 'LOOKUP' }>['config'];
        if (config.tableId.toLowerCase() !== id) continue;
        for (const { column, var: target } of config.assign ?? []) {
          const type = flow.compiled.variables[target]?.type;
          if (type) entry.reads.set(column, (entry.reads.get(column) ?? new Set()).add(type));
        }
      }
      used.set(id, entry);
    }
  return used;
}

const summary = (row: TableRow, usedBy: { id: string; name: string }[] = []): DataTableSummary => ({
  id: row.id,
  name: row.name,
  description: row.description,
  columns: row.columns,
  rowCount: row.row_count,
  revision: row.revision,
  updatedAt: row.updated_at.toISOString(),
  usedBy,
});

const snapshot = (
  row: Pick<TableRow, 'name' | 'description' | 'columns' | 'row_count' | 'revision'>,
) => ({
  name: row.name,
  description: row.description,
  columns: row.columns as unknown as Prisma.InputJsonArray,
  rowCount: row.row_count,
  // a change of values alone still differs, without keeping the values
  revision: row.revision,
});

async function audit(
  tx: Tx,
  actor: DataTableActor,
  action: 'CREATED' | 'UPDATED' | 'DELETED',
  tableId: string,
  before: Prisma.InputJsonObject | null,
  after: Prisma.InputJsonObject | null,
) {
  await tx.flowDataTableAuditEvent.create({
    data: {
      tenantId: actor.tenantId,
      tableId,
      actorUserId: actor.userId,
      action,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      correlationId: randomUUID(),
    },
  });
}

async function lockTable(tx: Tx, tenantId: string, id: string): Promise<TableRow> {
  const [row] = await tx.$queryRaw<TableRow[]>(Prisma.sql`
    SELECT id, name, description, columns, rows, row_count, revision, updated_at FROM flow_data_tables
    WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`);
  if (!row) throw new FlowError('NOT_FOUND');
  return row;
}

function nameTaken(error: unknown): boolean {
  return (
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      (error.code === 'P2002' || String(error.meta?.code ?? '') === '23505')) ||
    (error instanceof Error && /flow_data_tables_name_key/.test(error.message))
  );
}

export class FlowDataTables {
  constructor(private readonly database: PrismaClient) {}

  private tenant<T>(actor: DataTableActor, work: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantDatabaseTransaction(this.database, actor.tenantId, work);
  }

  async list(actor: DataTableActor): Promise<{ canEdit: boolean; tables: DataTableSummary[] }> {
    return this.tenant(actor, async (tx) => {
      const role = await roleOf(tx, actor);
      const [rows, used] = await Promise.all([
        tx.$queryRaw<TableRow[]>(Prisma.sql`
          SELECT id, name, description, columns, '[]'::jsonb AS rows, row_count, revision, updated_at
          FROM flow_data_tables WHERE tenant_id = ${actor.tenantId}::uuid ORDER BY name, id`),
        usage(tx, actor.tenantId),
      ]);
      return {
        canEdit: role === 'ADMIN',
        tables: rows.map((row) => summary(row, used.get(row.id)?.flows)),
      };
    });
  }

  async detail(actor: DataTableActor, value: string): Promise<DataTableDetail> {
    const id = flowUuid(value);
    return this.tenant(actor, async (tx) => {
      await roleOf(tx, actor);
      const [row] = await tx.$queryRaw<TableRow[]>(Prisma.sql`
        SELECT id, name, description, columns, rows, row_count, revision, updated_at FROM flow_data_tables
        WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid`);
      if (!row) throw new FlowError('NOT_FOUND');
      const used = await usage(tx, actor.tenantId, id);
      return { ...summary(row, used.get(id)?.flows), rows: row.rows };
    });
  }

  async create(actor: DataTableActor, body: unknown): Promise<DataTableDetail> {
    const input = record(body);
    const name = parseName(input.name);
    const description = parseDescription(input.description);
    const columns = parseColumns(input.columns ?? []);
    const rows = parseRows(input.rows ?? [], columns);
    try {
      return await this.tenant(actor, async (tx) => {
        await requireAdmin(tx, actor);
        const [row] = await tx.$queryRaw<TableRow[]>(Prisma.sql`
          INSERT INTO flow_data_tables(tenant_id, name, description, columns, rows, row_count,
            created_by_user_id, updated_by_user_id)
          VALUES (${actor.tenantId}::uuid, ${name}, ${description}, ${JSON.stringify(columns)}::jsonb,
            ${JSON.stringify(rows)}::jsonb, ${rows.length}, ${actor.userId}::uuid, ${actor.userId}::uuid)
          RETURNING id, name, description, columns, rows, row_count, revision, updated_at`);
        await audit(tx, actor, 'CREATED', row!.id, null, snapshot(row!));
        return { ...summary(row!), rows: row!.rows };
      });
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN');
      throw error;
    }
  }

  async update(actor: DataTableActor, value: string, body: unknown): Promise<DataTableDetail> {
    const id = flowUuid(value);
    const input = record(body);
    const name = parseName(input.name);
    const description = parseDescription(input.description);
    const columns = parseColumns(input.columns);
    const rows = parseRows(input.rows, columns);
    try {
      return await this.tenant(actor, async (tx) => {
        await requireAdmin(tx, actor);
        // a flow being published holds the table FOR SHARE: this waits, then sees what it reads
        const before = await lockTable(tx, actor.tenantId, id);
        if (input.expectedRevision !== before.revision) throw new FlowError('REVISION_CONFLICT');
        const used = (await usage(tx, actor.tenantId, id)).get(id);
        for (const [column, types] of used?.reads ?? []) {
          const kept = columns.find((candidate) => candidate.key === column);
          if (!kept || [...types].some((type) => type !== kept.type))
            throw new FlowError('IN_USE', { field: `columns.${column}` });
        }
        const [row] = await tx.$queryRaw<TableRow[]>(Prisma.sql`
          UPDATE flow_data_tables SET name = ${name}, description = ${description},
            columns = ${JSON.stringify(columns)}::jsonb, rows = ${JSON.stringify(rows)}::jsonb,
            row_count = ${rows.length}, revision = revision + 1, updated_by_user_id = ${actor.userId}::uuid,
            updated_at = now()
          WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid
          RETURNING id, name, description, columns, rows, row_count, revision, updated_at`);
        await audit(tx, actor, 'UPDATED', id, snapshot(before), snapshot(row!));
        return { ...summary(row!, used?.flows), rows: row!.rows };
      });
    } catch (error) {
      if (nameTaken(error)) throw new FlowError('NAME_TAKEN');
      throw error;
    }
  }

  async remove(actor: DataTableActor, value: string): Promise<{ id: string }> {
    const id = flowUuid(value);
    return this.tenant(actor, async (tx) => {
      await requireAdmin(tx, actor);
      const row = await lockTable(tx, actor.tenantId, id);
      if (
        (await usage(tx, actor.tenantId, id)).has(id) ||
        (await lookingUpNow(tx, actor.tenantId, id))
      )
        throw new FlowError('IN_USE');
      await tx.$executeRaw`DELETE FROM flow_data_tables WHERE tenant_id = ${actor.tenantId}::uuid AND id = ${id}::uuid`;
      await audit(tx, actor, 'DELETED', id, snapshot(row), null);
      return { id };
    });
  }
}

/** whether work still in a flow runs a version (or a subflow it pinned) that looks the table up */
async function lookingUpNow(tx: Tx, tenantId: string, tableId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`
    SELECT 1 FROM flow_runs r
    JOIN flow_versions v ON v.tenant_id = r.tenant_id AND (
      v.id = r.flow_version_id
      OR v.id::text IN (SELECT value FROM jsonb_each_text(COALESCE(r.state -> 'pins', '{}'::jsonb)))
    )
    WHERE r.tenant_id = ${tenantId}::uuid AND r.ended_at IS NULL
      AND v.compiled -> 'references' -> 'dataTableIds' ? ${tableId}
    LIMIT 1`);
  return rows.length > 0;
}
