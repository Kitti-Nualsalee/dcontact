import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import type { ConsumedEvent, InvalidKafkaMessage } from '@d-contact/kafka';
import { KAFKA_TOPICS, type TelephonyCallEvent } from '@d-contact/shared';
import { createInboundVoiceHandler } from './inbound-voice-consumer.js';
import { InboundVoiceRouter } from './inbound-voice-router.js';

const owner = new PrismaClient();
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});

function consumed(
  tenantId: string,
  callUuid: string,
  type: string,
  destination: string,
): ConsumedEvent<TelephonyCallEvent> {
  const eventId = randomUUID();
  return {
    topic: KAFKA_TOPICS.TELEPHONY_EVENTS,
    key: callUuid,
    timestamp: '0',
    partition: 0,
    offset: '43',
    idempotencyKey: { consumerGroup: 'test', tenantId, eventId },
    event: {
      eventId,
      type,
      tenantId,
      occurredAt: new Date().toISOString(),
      correlationId: callUuid,
      orderingKey: callUuid,
      payload: {
        callUuid,
        vendor: 'freeswitch',
        telephonyNodeId: 'fs-test',
        caller: '0810000004',
        destination,
      },
    },
  };
}

test('a call the Router can never route goes to the DLQ and the next call still reaches its queue', async (t) => {
  const tenantId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: `Router ${tenantId}`,
      slug: `router-${tenantId}`,
      sipDomain: `${tenantId}.router.test`,
    },
  });
  await owner.queue.create({
    data: { id: queueId, tenantId, name: 'Voice queue', channels: ['VOICE'] },
  });
  await owner.voiceDestination.create({ data: { tenantId, destination: '2000', queueId } });
  t.after(async () => {
    await owner.interactionEvent.deleteMany({ where: { tenantId } });
    await owner.interaction.deleteMany({ where: { tenantId } });
    await owner.voiceDestination.deleteMany({ where: { tenantId } });
    await owner.queue.deleteMany({ where: { tenantId } });
    await owner.tenant.delete({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });

  const quarantined: InvalidKafkaMessage[] = [];
  const handle = createInboundVoiceHandler(
    new InboundVoiceRouter(application, {
      publish: async () => undefined,
      eventId: () => randomUUID(),
      now: () => new Date().toISOString(),
    }),
    {
      publish: async (message) => {
        quarantined.push(message);
      },
    },
    () => undefined,
  );

  const strayCall = randomUUID();
  for (const type of ['call.created', 'call.answered', 'call.input', 'call.hangup']) {
    await handle(consumed(tenantId, strayCall, type, '0810000005'));
  }
  assert.deepEqual(
    quarantined.map(({ error }) => error.message),
    [
      'no active direct voice destination for inbound call',
      'no interaction for this call',
      'no interaction for this call',
      'no interaction for this call',
    ],
  );
  assert.equal(quarantined[0]?.offset, '43');

  const delivery = consumed(tenantId, randomUUID(), 'call.created', '0810000005');
  await handle({
    ...delivery,
    event: {
      ...delivery.event,
      payload: { ...delivery.event.payload, deliveryId: randomUUID() },
    },
  });

  const goodCall = randomUUID();
  await handle(consumed(tenantId, goodCall, 'call.created', '2000'));
  assert.equal(quarantined.length, 4);
  const interaction = await owner.interaction.findFirstOrThrow({
    where: { tenantId, externalId: goodCall },
  });
  assert.equal(interaction.state, 'QUEUED');
});

test('a temporary failure still propagates so Kafka retries', async () => {
  const event = consumed(randomUUID(), randomUUID(), 'call.created', '2000');
  const published: unknown[] = [];
  await assert.rejects(
    createInboundVoiceHandler(
      { handle: () => Promise.reject(new Error('database is down')) },
      {
        publish: async (message) => {
          published.push(message);
        },
      },
    )(event),
    /database is down/,
  );
  assert.equal(published.length, 0);
});
