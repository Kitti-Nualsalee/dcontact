import { Prisma } from '@d-contact/db';

/** AM2.1: how a managed voice queue offers its calls to Agents and how long its callers wait. */
export interface QueueDistribution {
  offerTimeoutSec: number;
  /** how long an Agent who missed a call is not offered calls of this queue; 0 = only that call */
  noAnswerRestSec: number;
  maxWaitSec: number;
  /** what happens when the wait ends */
  limitAction: 'HANGUP' | 'OVERFLOW_QUEUE';
  overflowQueueId: string | null;
  routingStrategy: (typeof STRATEGIES)[number];
  /** queues with a higher number are offered Agents first */
  priority: number;
  slaThresholdSec: number;
  slaTargetPct: number;
  /**
   * AM2.6: seconds of waiting after which `skillRelaxBy` lower skill levels are enough; 0 = never.
   * Both are absent in a command of an older Console: what is stored stays.
   */
  skillRelaxAfterSec?: number;
  skillRelaxBy?: number;
}

const STRATEGIES = [
  'LONGEST_AVAILABLE_IDLE',
  'LONGEST_SINCE_LAST_INTERACTION',
  'ROUND_ROBIN',
] as const;

/** The ranges the managed runtime was tested with; the database repeats those of the policy (migration 20261225090000). */
export const DISTRIBUTION_RANGES = {
  offerTimeoutSec: [10, 60],
  noAnswerRestSec: [0, 600],
  maxWaitSec: [15, 180],
  priority: [0, 10],
  slaThresholdSec: [5, 300],
  slaTargetPct: [1, 100],
  skillRelaxAfterSec: [0, 170],
  skillRelaxBy: [1, 4],
} as const;

const FIELDS = [
  ...Object.keys(DISTRIBUTION_RANGES),
  'limitAction',
  'overflowQueueId',
  'routingStrategy',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Reads a whole set of values, or calls `invalid` with the first field that is wrong. */
export function parseDistribution(
  raw: unknown,
  invalid: (field: string) => never,
): QueueDistribution {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('distribution');
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some((key) => !FIELDS.includes(key))) return invalid('distribution');
  const number = (field: keyof typeof DISTRIBUTION_RANGES) => {
    const [least, most] = DISTRIBUTION_RANGES[field];
    const value = body[field];
    return typeof value === 'number' && Number.isInteger(value) && value >= least && value <= most
      ? value
      : invalid(field);
  };
  const offerTimeoutSec = number('offerTimeoutSec');
  const maxWaitSec = number('maxWaitSec');
  if (maxWaitSec < offerTimeoutSec) return invalid('maxWaitSec');
  const limitAction = body.limitAction;
  if (limitAction !== 'HANGUP' && limitAction !== 'OVERFLOW_QUEUE') return invalid('limitAction');
  let overflowQueueId: string | null = null;
  if (limitAction === 'OVERFLOW_QUEUE') {
    if (typeof body.overflowQueueId !== 'string' || !UUID.test(body.overflowQueueId))
      return invalid('overflowQueueId');
    overflowQueueId = body.overflowQueueId.toLowerCase();
  } else if (body.overflowQueueId !== null && body.overflowQueueId !== undefined)
    return invalid('overflowQueueId');
  const routingStrategy = STRATEGIES.find((strategy) => strategy === body.routingStrategy);
  if (!routingStrategy) return invalid('routingStrategy');
  const relax =
    body.skillRelaxAfterSec === undefined && body.skillRelaxBy === undefined
      ? {}
      : {
          skillRelaxAfterSec: number('skillRelaxAfterSec'),
          skillRelaxBy: number('skillRelaxBy'),
        };
  // it would never happen
  if (relax.skillRelaxAfterSec && relax.skillRelaxAfterSec >= maxWaitSec)
    return invalid('skillRelaxAfterSec');
  return {
    offerTimeoutSec,
    noAnswerRestSec: number('noAnswerRestSec'),
    maxWaitSec,
    limitAction,
    overflowQueueId,
    routingStrategy,
    priority: number('priority'),
    slaThresholdSec: number('slaThresholdSec'),
    slaTargetPct: number('slaTargetPct'),
    ...relax,
  };
}

/** The values of the managed queues among `queueIds`; a legacy queue has none. */
export async function readDistributions(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueIds: string[],
): Promise<Map<string, QueueDistribution>> {
  if (!queueIds.length) return new Map();
  const rows = await tx.$queryRaw<(QueueDistribution & { queueId: string })[]>`
    SELECT q.id AS "queueId",p.offer_timeout_sec AS "offerTimeoutSec",p.no_answer_rest_sec AS "noAnswerRestSec",
      p.max_total_preanswer_sec AS "maxWaitSec",p.terminal_action AS "limitAction",
      p.overflow_queue_id AS "overflowQueueId",q.routing_strategy AS "routingStrategy",q.priority,
      q.sla_threshold_sec AS "slaThresholdSec",q.sla_target_pct AS "slaTargetPct",
      p.skill_relax_after_sec AS "skillRelaxAfterSec",p.skill_relax_by AS "skillRelaxBy"
    FROM queues q JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
    WHERE q.tenant_id=${tenantId}::uuid AND q.voice_config_version=1 AND q.id=ANY(${queueIds}::uuid[])`;
  return new Map(rows.map(({ queueId, ...distribution }) => [queueId, distribution]));
}

/** The policy as older clients read it. */
export function policyView(distribution: QueueDistribution | undefined) {
  return distribution
    ? {
        version: 1,
        offerTimeoutSec: distribution.offerTimeoutSec,
        maxTotalPreanswerSec: distribution.maxWaitSec,
        terminalAction: distribution.limitAction,
        skipTimedOutAgent: true,
      }
    : null;
}

/** Must run inside the QUEUE_UPDATE command of the queue: the database refuses it otherwise. */
export async function writePolicy(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueId: string,
  distribution: QueueDistribution,
  invalid: (field: string) => never,
): Promise<void> {
  const [row] = await tx.$queryRaw<
    { unreachable: boolean }[]
  >`UPDATE voice_managed_queue_policies SET offer_timeout_sec=${distribution.offerTimeoutSec},
    no_answer_rest_sec=${distribution.noAnswerRestSec},max_total_preanswer_sec=${distribution.maxWaitSec},
    terminal_action=${distribution.limitAction},overflow_queue_id=${distribution.overflowQueueId}::uuid,
    skill_relax_after_sec=COALESCE(${distribution.skillRelaxAfterSec ?? null}::int,skill_relax_after_sec),
    skill_relax_by=COALESCE(${distribution.skillRelaxBy ?? null}::int,skill_relax_by)
    WHERE tenant_id=${tenantId}::uuid AND queue_id=${queueId}::uuid
    RETURNING skill_relax_after_sec>=max_total_preanswer_sec AS unreachable`;
  // the stored relaxation of a client that did not send it: a shorter wait would switch it off without a word
  if (row?.unreachable) invalid('maxWaitSec');
}
