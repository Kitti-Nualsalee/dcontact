/** #1201, #1214: what every flow host loads for the engine, whatever the channel (ADR-042). */
import { createHmac, randomInt } from 'node:crypto';
import { Prisma } from '@d-contact/db';
import {
  dataTableOf,
  type BusinessClosure,
  type BusinessHoursSchedule,
  type DataTableColumn,
  type FlowDataTable,
  type FlowEffect,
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

/**
 * #1372 6g the secret the survey's customer key is made with, kept outside the database: a plain hash of a phone
 * number is undone by trying every number. Without it (or shorter than 32 bytes) a flow asks no survey
 */
export function surveyKeySecret(): string | null {
  const secret = process.env.FLOW_SURVEY_KEY_SECRET;
  return secret && Buffer.byteLength(secret, 'utf8') >= 32 ? secret : null;
}

/**
 * #1372 6g who a survey asks, as a keyed hash: the contact the work is linked to, else the caller's number or the
 * chat thread. Null when the customer cannot be told apart (a hidden number): then nobody is held back
 */
export function surveyContactKey(
  tenantId: string,
  who: { contactId?: string | null; address?: string | null },
): string | null {
  const secret = surveyKeySecret();
  const name = who.contactId
    ? `contact:${who.contactId.toLowerCase()}`
    : who.address
      ? `address:${who.address}`
      : null;
  return secret && name
    ? createHmac('sha256', secret).update(`${tenantId.toLowerCase()}:${name}`).digest('hex')
    : null;
}

/**
 * #1372 6g what a flow with a SURVEY step needs: when this customer was last asked, and a roll for the sample
 * (FlowEnvironment.surveyAskedAt / surveyRoll)
 */
export async function loadSurveyEnvironment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  asks: boolean | undefined,
  contactKey: string | null,
): Promise<
  | { surveyAskedAt: string | null; surveyRoll: number }
  | { surveyUnavailable: true }
  | Record<string, never>
> {
  if (!asks) return {};
  if (!surveyKeySecret()) return { surveyUnavailable: true };
  let surveyAskedAt: string | null = null;
  if (contactKey) {
    const [last] = await tx.$queryRaw<{ asked_at: Date }[]>(Prisma.sql`
      SELECT asked_at FROM flow_survey_responses
      WHERE tenant_id = ${tenantId}::uuid AND contact_key = ${contactKey}
      ORDER BY asked_at DESC LIMIT 1`);
    surveyAskedAt = last ? last.asked_at.toISOString() : null;
  }
  return { surveyAskedAt, surveyRoll: randomInt(100) };
}

/** #1372 6g keeps a survey question a flow asked: the answer, or that it was not answered */
export async function recordSurveyResponse(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    interactionId: string;
    flowId: string;
    flowVersionId: string;
    runId: string;
    channel: string;
    queueId: string | null;
    agentId: string | null;
    contactKey: string | null;
    effect: Extract<FlowEffect, { type: 'survey' }>;
    now: Date;
  },
): Promise<void> {
  const { effect } = input;
  const normalized =
    effect.score === null ? null : Math.round(((effect.score - 1) / (effect.scale - 1)) * 100);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO flow_survey_responses (tenant_id, interaction_id, flow_id, flow_version_id, run_id, node_id,
      node_flow_id, node_flow_version_id, channel, kind, score, scale, score_normalized, queue_id, agent_id,
      contact_key, asked_at)
    VALUES (${input.tenantId}::uuid, ${input.interactionId}::uuid, ${input.flowId}::uuid,
      ${input.flowVersionId}::uuid, ${input.runId}::uuid, ${effect.nodeId}, ${effect.subflow?.flowId ?? null}::uuid,
      ${effect.subflow?.versionId ?? null}::uuid, ${input.channel}, ${effect.kind},
      ${effect.score}, ${effect.scale}, ${normalized}, ${input.queueId}::uuid, ${input.agentId}::uuid,
      ${input.contactKey}, ${input.now.toISOString()}::timestamptz)`);
}
