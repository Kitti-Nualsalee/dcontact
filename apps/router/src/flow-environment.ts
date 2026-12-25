/** #1201, #1214: what every flow host loads for the engine, whatever the channel (ADR-042). */
import { Prisma } from '@d-contact/db';
import {
  dataTableKey,
  type BusinessClosure,
  type BusinessHoursSchedule,
  type DataTableColumn,
  type FlowDataTable,
  type FlowScalar,
  type WeeklyWindow,
} from '@d-contact/flow-engine';

const dateOnly = (value: Date) => value.toISOString().slice(0, 10);

/** The closures of a set in the shape the evaluator reads. */
export function closuresForEvaluation(
  rows: readonly {
    startDate: Date;
    endDate: Date;
    startTime: string | null;
    endTime: string | null;
    recursYearly: boolean;
  }[],
): BusinessClosure[] {
  return rows.map((row) => ({
    startDate: dateOnly(row.startDate),
    endDate: dateOnly(row.endDate),
    ...(row.startTime !== null && row.endTime !== null
      ? { startTime: row.startTime, endTime: row.endTime }
      : {}),
    recursYearly: row.recursYearly,
  }));
}

/**
 * The business-hours schedules a flow refers to, keyed by lowercase id, with the closures each observes.
 * A schedule switched back to DRAFT is not read: the condition fails and the flow's fallback runs.
 */
export async function loadFlowBusinessHours(
  tx: Prisma.TransactionClient,
  tenantId: string,
  ids: readonly string[],
): Promise<Record<string, BusinessHoursSchedule>> {
  const schedules: Record<string, BusinessHoursSchedule> = {};
  if (!ids.length) return schedules;
  const rows = await tx.businessHours.findMany({
    where: { tenantId, id: { in: [...ids] }, status: 'ACTIVE' },
    select: {
      id: true,
      timezone: true,
      weekly: true,
      closureSet: { select: { closures: true } },
    },
  });
  for (const row of rows)
    schedules[row.id.toLowerCase()] = {
      timezone: row.timezone,
      weekly: (Array.isArray(row.weekly) ? row.weekly : []) as unknown as WeeklyWindow[],
      closures: closuresForEvaluation(row.closureSet?.closures ?? []),
    };
  return schedules;
}

/** #1372 6f a stored data table as the engine reads it: each row by the key a LOOKUP compares */
export function dataTableOf(row: {
  columns: DataTableColumn[];
  rows: FlowScalar[][];
}): FlowDataTable {
  return {
    columns: row.columns,
    rows: Object.fromEntries(row.rows.map(([key, ...values]) => [dataTableKey(key), values])),
  };
}

/**
 * #1372 6f the data tables a flow looks up, keyed by lowercase id. A table that is gone is left out, so its LOOKUP
 * fails to the fallback
 */
export async function loadDataTables(
  tx: Prisma.TransactionClient,
  tenantId: string,
  ids: readonly string[] | undefined,
): Promise<Record<string, FlowDataTable> | undefined> {
  if (!ids?.length) return undefined;
  const rows = await tx.$queryRaw<
    { id: string; columns: DataTableColumn[]; rows: FlowScalar[][] }[]
  >(Prisma.sql`
    SELECT id, columns, rows FROM flow_data_tables
    WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${[...ids]}::uuid[])`);
  return Object.fromEntries(rows.map((row) => [row.id.toLowerCase(), dataTableOf(row)]));
}
