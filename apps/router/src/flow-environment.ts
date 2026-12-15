/** #1201, #1214: what every flow host loads for the engine, whatever the channel (ADR-042). */
import type { Prisma } from '@d-contact/db';
import type { BusinessClosure, BusinessHoursSchedule, WeeklyWindow } from '@d-contact/flow-engine';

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
