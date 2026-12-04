import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { withTenantDatabaseTransaction, type Prisma, type PrismaClient } from '@d-contact/db';
import {
  createConsumer,
  createDlqPublisher,
  createProducer,
  type DcConsumer,
  type DcDlqPublisher,
  type DcProducer,
  type EventIdempotencyStore,
} from '@d-contact/kafka';
import { KAFKA_TOPICS } from '@d-contact/shared';
import { internalChatEnabled } from './internal-chat-access.js';
import { describeBackgroundError, startBackgroundLoop } from './background-loop.js';

export type ChatAudience = { audience: 'user' | 'team'; audienceId: string };
const CHAT_CONSUMER_PREFIX = 'dcontact-api-collab-';

export function recordChatEvent(
  tx: Prisma.TransactionClient,
  tenantId: string,
  eventType: 'message.sent' | 'message.read',
  target: ChatAudience,
) {
  return tx.$executeRaw`
    INSERT INTO ic_event_outbox (id, tenant_id, audience, audience_id, event_type)
    VALUES (${randomUUID()}::uuid, ${tenantId}::uuid, ${target.audience}, ${target.audienceId}::uuid, ${eventType})`;
}

export async function publishChatEvents(
  database: PrismaClient,
  producer: DcProducer,
  tenantId: string,
) {
  return withTenantDatabaseTransaction(
    database,
    tenantId,
    async (tx) => {
      const [claim] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext('internal_chat_outbox'), hashtext(${tenantId})) AS locked`;
      if (!claim?.locked) return 0;
      const pending = await tx.$queryRaw<
        (ChatAudience & { id: string; eventType: string; createdAt: Date })[]
      >`
      SELECT id, audience, audience_id AS "audienceId", event_type AS "eventType", created_at AS "createdAt"
      FROM ic_event_outbox WHERE tenant_id = ${tenantId}::uuid
      ORDER BY created_at, id LIMIT 25`;
      for (const row of pending) {
        await producer.send(KAFKA_TOPICS.COLLAB_EVENTS, {
          type: row.eventType,
          tenantId,
          eventId: row.id,
          correlationId: row.id,
          occurredAt: row.createdAt.toISOString(),
          orderingKey: `${tenantId}:${row.audience}:${row.audienceId}`,
          payload: { audience: row.audience, audienceId: row.audienceId },
        });
        await tx.$executeRaw`
        DELETE FROM ic_event_outbox WHERE tenant_id = ${tenantId}::uuid AND id = ${row.id}::uuid`;
      }
      return pending.length;
    },
    { timeout: 15_000 },
  );
}

export function startChatEventRelay(database: PrismaClient) {
  let producer: DcProducer | undefined;
  let activeTenants: string[] = [];
  let refreshAt = 0;
  return startBackgroundLoop({
    name: 'internal_chat.outbox',
    intervalMs: 500,
    work: async () => {
      if (Date.now() >= refreshAt) {
        const tenants = await database.tenant.findMany({
          where: { lifecycleStatus: 'ACTIVE' },
          select: { id: true },
        });
        const enabled: string[] = [];
        for (const { id } of tenants) {
          const binding = await withTenantDatabaseTransaction(database, id, (tx) =>
            tx.tenantPlanBinding.findUnique({
              where: { tenantId: id },
              select: { entitlements: true },
            }),
          );
          if (internalChatEnabled(binding?.entitlements)) enabled.push(id);
        }
        activeTenants = enabled;
        refreshAt = Date.now() + 15_000;
      }
      for (const id of activeTenants) {
        const pending = await withTenantDatabaseTransaction(database, id, (tx) =>
          tx.internalChatEvent.findFirst({ where: { tenantId: id }, select: { id: true } }),
        );
        if (!pending) continue;
        producer ??= await createProducer('dcontact-api-collab-outbox');
        try {
          await publishChatEvents(database, producer, id);
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'internal_chat.outbox_publish_failed',
              ...describeBackgroundError(error),
            }),
          );
        }
      }
    },
  });
}

export function startChatEventConsumer(
  database: PrismaClient,
  deliver: (tx: Prisma.TransactionClient, tenantId: string, target: ChatAudience) => Promise<void>,
) {
  const groupId = CHAT_CONSUMER_PREFIX + hostname() + '-' + process.pid;
  const receipts: EventIdempotencyStore<Prisma.TransactionClient> = {
    durability: 'DURABLE',
    execute: (key, work) =>
      withTenantDatabaseTransaction(database, key.tenantId, async (tx) => {
        const added = await tx.$executeRaw`
        INSERT INTO ic_event_inbox (consumer_group, tenant_id, event_id)
        VALUES (${key.consumerGroup}, ${key.tenantId}::uuid, ${key.eventId})
        ON CONFLICT DO NOTHING`;
        if (!added) return 'duplicate';
        await work(tx);
        return 'processed';
      }),
  };
  const maintenance = startBackgroundLoop({
    name: 'internal_chat.consumer_receipts',
    intervalMs: 60 * 60_000,
    work: async () => {
      const tenants = await database.tenant.findMany({ select: { id: true } });
      for (const { id } of tenants) {
        await withTenantDatabaseTransaction(
          database,
          id,
          (tx) => tx.$executeRaw`
          DELETE FROM ic_event_inbox
          WHERE tenant_id = ${id}::uuid AND starts_with(consumer_group, ${CHAT_CONSUMER_PREFIX})
            AND completed_at < CURRENT_TIMESTAMP - INTERVAL '1 day'`,
        );
      }
    },
  });
  let stopped = false;
  let consumer: DcConsumer | undefined;
  let publisher: DcDlqPublisher | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let onReady: () => void;
  const ready = new Promise<void>((resolve) => {
    onReady = resolve;
  });

  async function connect() {
    try {
      publisher = await createDlqPublisher(groupId);
      if (stopped) {
        await publisher.disconnect();
        return;
      }
      consumer = await createConsumer({
        clientId: groupId,
        groupId,
        topics: [KAFKA_TOPICS.COLLAB_EVENTS],
        idempotency: receipts,
        dlq: publisher,
        handler: async ({ event }, tx) => {
          const { audience, audienceId } = event.payload;
          if (
            (event.type === 'message.sent' || event.type === 'message.read') &&
            (audience === 'user' || audience === 'team') &&
            typeof audienceId === 'string' &&
            /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(audienceId)
          )
            await deliver(tx, event.tenantId, { audience, audienceId });
        },
      });
      if (stopped) {
        await consumer.disconnect();
        return;
      }
      await consumer.ready();
      onReady();
    } catch (error) {
      await consumer?.disconnect().catch(() => undefined);
      await publisher?.disconnect().catch(() => undefined);
      consumer = undefined;
      publisher = undefined;
      if (stopped) return;
      console.error(
        JSON.stringify({
          event: 'internal_chat.consumer_connect_failed',
          ...describeBackgroundError(error),
        }),
      );
      retry = setTimeout(() => void connect(), 10_000);
      retry.unref();
    }
  }
  void connect();
  return {
    ready: () => ready,
    async stop() {
      stopped = true;
      clearTimeout(retry);
      maintenance.stop();
      await consumer?.disconnect();
      await publisher?.disconnect();
    },
  };
}
