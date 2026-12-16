import { Prisma } from '@d-contact/db';

/** AM2.3: when a managed voice queue takes calls, and what a call meets that arrives outside those hours. */
export interface QueueHours {
  /** `null` = at any time */
  businessHoursId: string | null;
  closedAction: 'HANGUP' | 'OVERFLOW_QUEUE';
  closedQueueId: string | null;
}

const FIELDS = ['businessHoursId', 'closedAction', 'closedQueueId'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Reads a whole set of values, or calls `invalid` with the first field that is wrong. */
export function parseQueueHours(raw: unknown, invalid: (field: string) => never): QueueHours {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('hours');
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some((key) => !FIELDS.includes(key))) return invalid('hours');
  const id = (field: 'businessHoursId' | 'closedQueueId') => {
    const value = body[field];
    if (value === null || value === undefined) return null;
    return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : invalid(field);
  };
  const businessHoursId = id('businessHoursId');
  const closedQueueId = id('closedQueueId');
  const { closedAction } = body;
  if (closedAction !== 'HANGUP' && closedAction !== 'OVERFLOW_QUEUE')
    return invalid('closedAction');
  // a queue that never closes has nothing to do when it is closed
  if (closedAction === 'OVERFLOW_QUEUE' && !businessHoursId) return invalid('closedAction');
  if ((closedAction === 'OVERFLOW_QUEUE') !== (closedQueueId !== null))
    return invalid('closedQueueId');
  return { businessHoursId, closedAction, closedQueueId };
}

/** The values of the managed queues among `queueIds`; a legacy queue has none. */
export async function readQueueHours(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueIds: string[],
): Promise<Map<string, QueueHours>> {
  if (!queueIds.length) return new Map();
  const rows = await tx.$queryRaw<(QueueHours & { queueId: string })[]>`
    SELECT q.id AS "queueId",p.business_hours_id AS "businessHoursId",p.closed_action AS "closedAction",
      p.closed_queue_id AS "closedQueueId"
    FROM queues q JOIN voice_managed_queue_policies p ON p.tenant_id=q.tenant_id AND p.queue_id=q.id
    WHERE q.tenant_id=${tenantId}::uuid AND q.voice_config_version=1 AND q.id=ANY(${queueIds}::uuid[])`;
  return new Map(rows.map(({ queueId, ...hours }) => [queueId, hours]));
}

/** Whether a queue may follow the schedule; holds it, so it cannot go back to draft before the commit. */
export async function holdActiveSchedule(
  tx: Prisma.TransactionClient,
  tenantId: string,
  businessHoursId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM business_hours
    WHERE tenant_id=${tenantId}::uuid AND id=${businessHoursId}::uuid AND status='ACTIVE' FOR SHARE`;
  return rows.length === 1;
}

/** Must run inside the QUEUE_UPDATE command of the queue: the database refuses it otherwise. */
export async function writeQueueHours(
  tx: Prisma.TransactionClient,
  tenantId: string,
  queueId: string,
  hours: QueueHours,
): Promise<void> {
  await tx.$executeRaw`UPDATE voice_managed_queue_policies SET business_hours_id=${hours.businessHoursId}::uuid,
    closed_action=${hours.closedAction},closed_queue_id=${hours.closedQueueId}::uuid
    WHERE tenant_id=${tenantId}::uuid AND queue_id=${queueId}::uuid`;
}
