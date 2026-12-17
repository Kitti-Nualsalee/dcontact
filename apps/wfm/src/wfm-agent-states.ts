/**
 * #1278 — the one way WFM reads `agent_state_logs`. The log is append-only: a writer inserts the new state and never
 * closes the one before, so an empty `ended_at` does not mean the state still holds (only the router's cooldown
 * break sets it, up front). A state ends when the person's next one starts, or at `ended_at` if that is earlier.
 */
import { Prisma } from '@d-contact/db';
import type { AgentState } from './wfm-adherence-rules.js';

type Tx = Prisma.TransactionClient;

export interface AgentStateRow {
  userId: string;
  state: AgentState;
  /** the tenant's Not Ready reason; the log's `reason` is the system's own note (a call id, a seed name), never read */
  reasonCode: string | null;
  startedAt: Date;
  /** null = this is the person's state right now */
  endedAt: Date | null;
}

/** `started_at` is a timestamp without time zone that holds UTC, whatever the session's time zone is */
const utc = (at: Date) => Prisma.sql`(${at.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * The states that held at some moment of `from`–`to`, by person and time, never overlapping. Starts from the last
 * row before `from`, so a state left running for weeks is found without reading the weeks.
 */
export async function agentStates(
  tx: Tx,
  tenantId: string,
  userIds: readonly string[],
  from: Date,
  to: Date,
): Promise<AgentStateRow[]> {
  if (!userIds.length) return [];
  return tx.$queryRaw<AgentStateRow[]>`
    SELECT person.id::text AS "userId", s.state::text AS state, s.reason_code AS "reasonCode",
      s.started_at AS "startedAt", s.ends_at AS "endedAt"
    FROM unnest(${[...new Set(userIds)]}::uuid[]) AS person(id)
    CROSS JOIN LATERAL (
      -- the window function keeps this a subquery per person, so each reads its own slice of the index
      SELECT l.id, l.state, l.reason_code, l.started_at,
        least(l.ended_at, lead(l.started_at) OVER (ORDER BY l.started_at, l.id)) AS ends_at
      FROM agent_state_logs l
      WHERE l.tenant_id = ${tenantId}::uuid AND l.user_id = person.id
        AND l.started_at >= coalesce((
          SELECT p.started_at FROM agent_state_logs p
          WHERE p.tenant_id = ${tenantId}::uuid AND p.user_id = person.id AND p.started_at <= ${utc(from)}
          ORDER BY p.started_at DESC LIMIT 1), ${utc(from)})
        -- one row past the end, to know when the last state of the window ended
        AND l.started_at <= coalesce((
          SELECT n.started_at FROM agent_state_logs n
          WHERE n.tenant_id = ${tenantId}::uuid AND n.user_id = person.id AND n.started_at > ${utc(to)}
          ORDER BY n.started_at LIMIT 1), ${utc(to)})
    ) s
    WHERE s.started_at <= ${utc(to)}
      AND (s.ends_at IS NULL OR (s.ends_at > s.started_at AND s.ends_at > ${utc(from)}))
    ORDER BY person.id, s.started_at, s.id`;
}

/** Active agents and supervisors whose latest state is not OFFLINE. */
export async function signedInUserIds(tx: Tx, tenantId: string, now: Date): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id::text AS id FROM users u
    JOIN LATERAL (
      SELECT s.state, s.ended_at FROM agent_state_logs s
      WHERE s.tenant_id = u.tenant_id AND s.user_id = u.id
      ORDER BY s.started_at DESC, s.id DESC LIMIT 1
    ) latest ON true
    WHERE u.tenant_id = ${tenantId}::uuid AND u.is_active AND u.role IN ('AGENT', 'SUPERVISOR')
      AND latest.state <> 'OFFLINE' AND (latest.ended_at IS NULL OR latest.ended_at > ${utc(now)})`;
  return rows.map((row) => row.id);
}

/** What people call a Not Ready reason, in both languages the Admin names it in */
export interface ReasonLabel {
  th: string;
  en: string;
}

/** The names of the tenant's Not Ready reasons by code, switched-off ones too: past states may still carry them. */
export async function notReadyReasonLabels(
  tx: Tx,
  tenantId: string,
): Promise<Map<string, ReasonLabel>> {
  const rows = await tx.$queryRaw<{ code: string; th: string; en: string }[]>`
    SELECT code, label_th AS th, label_en AS en FROM tenant_not_ready_reasons
    WHERE tenant_id = ${tenantId}::uuid`;
  return new Map(rows.map(({ code, th, en }) => [code, { th, en }]));
}
