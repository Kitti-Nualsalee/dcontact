import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@d-contact/db';
import {
  createConsumer,
  createDlqPublisher,
  createInMemoryIdempotencyStore,
  createProducer,
} from '@d-contact/kafka';
import { KAFKA_TOPICS, type TelephonyCallEvent } from '@d-contact/shared';
import { createInboundVoiceHandler } from './inbound-voice-consumer.js';
import { InboundVoiceRouter } from './inbound-voice-router.js';

async function main() {
  const database = new PrismaClient();
  const producer = await createProducer('dcontact-router');
  const dlq = await createDlqPublisher('dcontact-router-dlq');
  const router = new InboundVoiceRouter(database, {
    publish: (topic, event) => producer.send(topic, event),
    eventId: randomUUID,
    now: () => new Date().toISOString(),
  });
  const consumer = await createConsumer<TelephonyCallEvent>({
    clientId: 'dcontact-router',
    groupId: process.env.ROUTER_INBOUND_VOICE_GROUP_ID ?? 'dcontact-router-inbound-voice-v1',
    topics: [KAFKA_TOPICS.TELEPHONY_EVENTS],
    idempotency: createInMemoryIdempotencyStore(),
    dlq,
    handler: createInboundVoiceHandler(router, dlq),
  });
  const dueTimer = setInterval(() => {
    void router.processDue().catch((error: unknown) => {
      console.error('router due-work failed', error);
    });
  }, 1_000);
  dueTimer.unref();
  const shutdown = async () => {
    clearInterval(dueTimer);
    await Promise.all([
      consumer.disconnect(),
      producer.disconnect(),
      dlq.disconnect(),
      database.$disconnect(),
    ]);
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main();
