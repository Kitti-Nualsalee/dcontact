import { Prisma } from '@d-contact/db';

type Reach = 'ALL' | 'LISTED' | 'NONE';

/** T6 (#1267): where the Agents of a managed voice queue may transfer its calls to. */
export interface QueueTransfers {
  queues: Reach;
  /** the queues, with `queues` = LISTED */
  queueIds: string[];
  /** which Agents can be asked before a transfer */
  agents: Reach;
  /** their teams, with `agents` = LISTED */
  teamIds: string[];
}

const FIELDS = ['queues', 'queueIds', 'agents', 'teamIds'];
const REACH: unknown[] = ['ALL', 'LISTED', 'NONE'] satisfies Reach[];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LIST_MAX = 200;

/** Reads a whole set of values, or calls `invalid` with the first field that is wrong. */
export function parseQueueTransfers(
  raw: unknown,
  invalid: (field: string) => never,
): QueueTransfers {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('transfers');
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some((key) => !FIELDS.includes(key))) return invalid('transfers');
  const reach = (field: 'queues' | 'agents') =>
    REACH.includes(body[field]) ? (body[field] as Reach) : invalid(field);
  const ids = (field: 'queueIds' | 'teamIds', of: Reach) => {
    const list = body[field] ?? [];
    if (
      !Array.isArray(list) ||
      list.length > LIST_MAX ||
      list.some((id) => typeof id !== 'string' || !UUID.test(id))
    )
      return invalid(field);
    // a list goes with LISTED only, and an empty one would be NONE
    if ((of === 'LISTED') !== list.length > 0) return invalid(field);
    return [...new Set(list.map((id: string) => id.toLowerCase()))].sort();
  };
  const queues = reach('queues');
  const agents = reach('agents');
  return { queues, queueIds: ids('queueIds', queues), agents, teamIds: ids('teamIds', agents) };
}

/** The values of the managed queues among `queueIds`; a legacy queue has none. */
export async function readQueueTransfers(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueIds: string[],
): Promise<Map<string, QueueTransfers>> {
  if (!queueIds.length) return new Map();
  const rows = await tx.$queryRaw<(QueueTransfers & { queueId: string })[]>`
    SELECT q.id AS "queueId",p.transfer_queues AS queues,p.transfer_queue_ids AS "queueIds",
      p.transfer_agents AS agents,p.transfer_team_ids AS "teamIds"
    FROM queues q JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
    WHERE q.tenant_id=${tenantId}::uuid AND q.voice_config_version=1 AND q.id=ANY(${queueIds}::uuid[])`;
  return new Map(rows.map(({ queueId, ...transfers }) => [queueId, transfers]));
}

/** The first list with something that is not a managed voice queue or a team of the tenant, or the queue itself. */
export async function unknownTransferTarget(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueId: string,
  { queueIds, teamIds }: QueueTransfers,
): Promise<'queueIds' | 'teamIds' | undefined> {
  if (queueIds.includes(queueId)) return 'queueIds';
  const queues = await tx.queue.count({
    where: {
      tenantId,
      id: { in: queueIds },
      voiceConfigVersion: 1,
      channels: { has: 'VOICE' },
    },
  });
  if (queues !== queueIds.length) return 'queueIds';
  const teams = await tx.team.count({ where: { tenantId, id: { in: teamIds } } });
  return teams === teamIds.length ? undefined : 'teamIds';
}

/** Must run inside the QUEUE_UPDATE command of the queue: the database refuses it otherwise. */
export async function writeQueueTransfers(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueId: string,
  transfers: QueueTransfers,
): Promise<void> {
  await tx.$executeRaw`UPDATE voice_managed_queue_policies SET transfer_queues=${transfers.queues},
    transfer_queue_ids=${transfers.queueIds}::uuid[],transfer_agents=${transfers.agents},
    transfer_team_ids=${transfers.teamIds}::uuid[]
    WHERE tenant_id=${tenantId}::uuid AND queue_id=${queueId}::uuid`;
}
