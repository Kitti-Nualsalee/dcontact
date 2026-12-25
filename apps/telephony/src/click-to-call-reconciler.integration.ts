/**
 * #1359 what Telephony says about open click-to-call work, on real Postgres with the app role (`dcontact_app`, RLS):
 * the real enqueue creates the work; the line is a fake that answers the ESL reads.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { VoiceOriginateEnqueuer } from '@d-contact/delivery';
import type { KafkaEventEnvelope } from '@d-contact/kafka';
import type { TelephonyCallEvent } from '@d-contact/shared';
import {
  CLICK_TO_CALL_LEG_WAIT_MS,
  ClickToCallReconciler,
  failedOriginationUuid,
} from './click-to-call-reconciler.js';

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
test.after(() => Promise.all([owner.$disconnect(), application.$disconnect()]));

async function dial() {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const contactId = randomUUID();
  const identityId = randomUUID();
  const leaseId = randomUUID();
  const reservationId = randomUUID();
  const actionKey = `c2cr-${randomUUID()}`;
  const slug = `c2cr-${tenantId.slice(0, 8)}`;
  await owner.tenant.create({
    data: { id: tenantId, name: slug, slug, sipDomain: `${tenantId}.c2cr.test` },
  });
  await owner.user.create({
    data: {
      id: userId,
      tenantId,
      role: 'AGENT',
      email: `${userId}@c2cr.test`,
      passwordHash: 'test',
      displayName: 'Agent',
      extension: '1001',
    },
  });
  await owner.contact.create({ data: { id: contactId, tenantId, displayName: 'Test customer' } });
  await owner.contactIdentity.create({
    data: { id: identityId, tenantId, contactId, type: 'PHONE', value: '1990' },
  });
  await owner.agentWorkSessionLease.create({
    data: {
      id: leaseId,
      tenantId,
      userId,
      surface: 'workspace',
      acquiredAt: new Date(),
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
  await owner.agentSipCredential.create({
    data: {
      workSessionLeaseId: leaseId,
      tenantId,
      userId,
      extension: '1001',
      sipDomain: `${tenantId}.c2cr.test`,
      telephonyNodeId: 'fs-local',
      a1Hash: '0123456789abcdef0123456789abcdef',
      issuedAt: new Date(),
    },
  });
  await owner.cgReservation.create({
    data: {
      id: reservationId,
      tenantId,
      contactId,
      identityId,
      channel: 'VOICE',
      purpose: 'SERVICE',
      source: 'DPHONE_CLICK_TO_CALL',
      sourceId: leaseId,
      actionKey,
      inputHash: actionKey,
      expiresAt: new Date(Date.now() + 900_000),
      settlementStatus: 'UNCLAIMED',
    },
  });
  const allowed = async () => ({ status: 'ALLOWED', state: 'SANDBOX', replay: false }) as const;
  const result = await new VoiceOriginateEnqueuer(
    application,
    {
      claimReservationForDelivery: async () => ({ leaseVersion: 1 }),
      releaseBeforeSubmit: async () => undefined,
    } as never,
    { enabled: true, rollout: { evaluate: allowed, authorize: allowed } },
  ).enqueue({
    tenantId,
    userId,
    leaseId,
    actionKey,
    reservationId,
    contactId,
    identityId,
    correlationId: 'c2cr',
  });
  assert.equal(result.status, 'QUEUED');
  const originate = await owner.dlVoiceOriginate.findFirstOrThrow({ where: { tenantId } });
  const leg = originate.originationUuid;

  /** what FreeSWITCH would answer about the Agent leg and the leg bridged to it */
  const line = {
    exists: 'true',
    partner: '_undef_',
    answeredTime: '0',
  };
  const said: KafkaEventEnvelope<TelephonyCallEvent>[] = [];
  const clock = { ahead: 0 };
  const dropped = new Set<string>();
  const neverRun = new Set<string>();
  const partnerId = randomUUID();
  const reconciler = (nodeId = 'fs-local') =>
    new ClickToCallReconciler({
      database: application,
      nodeId,
      esl: {
        request: async (command) => {
          if (line.exists === 'down') throw new Error('ESL down');
          if (command === `api uuid_exists ${leg}`) return line.exists;
          if (command === `api uuid_getvar ${leg} bridge_uuid`) return line.partner;
          if (command === `api uuid_getvar ${partnerId} answered_time`) return line.answeredTime;
          throw new Error(`unexpected ${command}`);
        },
      },
      publish: async (event) => void said.push(event),
      isDropped: (uuid) => dropped.has(uuid),
      isNeverRun: (uuid) => neverRun.has(uuid),
      now: () => new Date(Date.now() + clock.ahead),
    });
  return { tenantId, originate, leg, line, said, clock, dropped, neverRun, partnerId, reconciler };
}

test('a live call is reported answered once the customer answered, and never ended', async () => {
  const f = await dial();
  const reconciler = f.reconciler();
  // long after every timeout: a leg that exists is a call that goes on
  f.clock.ahead = 24 * 60 * 60_000;
  await reconciler.tickTenant(f.tenantId);
  f.line.partner = f.partnerId;
  // bridged on early media: still ringing
  await reconciler.tickTenant(f.tenantId);
  assert.equal(f.said.length, 0);

  f.line.answeredTime = '1800000000000000';
  await reconciler.tickTenant(f.tenantId);
  assert.deepEqual(
    f.said.map((event) => [event.type, event.occurredAt, event.payload.recovered]),
    [['call.answered', new Date(1_800_000_000_000).toISOString(), true]],
  );
  assert.equal(f.said[0]!.orderingKey, f.leg);
  assert.equal(f.said[0]!.payload.deliveryId, f.originate.deliveryId);
});

test('a line that cannot be read is left alone', async () => {
  const f = await dial();
  const reconciler = f.reconciler();
  f.clock.ahead = CLICK_TO_CALL_LEG_WAIT_MS;
  for (const reply of ['down', '-ERR no reply', 'down']) {
    f.line.exists = reply;
    await reconciler.tickTenant(f.tenantId);
  }
  assert.equal(f.said.length, 0);
});

test('a leg that does not exist yet is waited for, then reported gone until the records move', async () => {
  const f = await dial();
  const reconciler = f.reconciler();
  f.line.exists = 'false';
  await reconciler.tickTenant(f.tenantId);
  await reconciler.tickTenant(f.tenantId);
  assert.equal(f.said.length, 0);

  f.clock.ahead = CLICK_TO_CALL_LEG_WAIT_MS;
  await reconciler.tickTenant(f.tenantId);
  assert.equal(f.said.length, 0);
  await reconciler.tickTenant(f.tenantId);
  await reconciler.tickTenant(f.tenantId);
  assert.deepEqual(
    f.said.map((event) => event.type),
    ['call.hangup', 'call.hangup'],
  );
});

test('a leg that existed or was dropped needs no waiting; one miss alone does not end a leg that existed', async () => {
  const f = await dial();
  const reconciler = f.reconciler();
  await owner.interaction.update({
    where: { id: f.originate.interactionId },
    data: { state: 'ACTIVE', answeredAt: new Date() },
  });
  f.line.exists = 'false';
  await reconciler.tickTenant(f.tenantId);
  f.line.exists = 'true';
  await reconciler.tickTenant(f.tenantId);
  f.line.exists = 'false';
  await reconciler.tickTenant(f.tenantId);
  assert.equal(f.said.length, 0);
  await reconciler.tickTenant(f.tenantId);
  assert.equal(f.said.length, 1);

  const cancelled = await dial();
  cancelled.line.exists = 'false';
  cancelled.dropped.add(cancelled.leg);
  const other = cancelled.reconciler();
  await other.tickTenant(cancelled.tenantId);
  assert.equal(cancelled.said.length, 1);
});

test('#1340 an answered leg this process dropped is not ended on the first miss: its own hangup may be on the way', async () => {
  const f = await dial();
  await owner.interaction.update({
    where: { id: f.originate.interactionId },
    data: { state: 'ACTIVE', answeredAt: new Date() },
  });
  f.dropped.add(f.leg);
  f.line.exists = 'false';
  const reconciler = f.reconciler();
  await reconciler.tickTenant(f.tenantId);
  assert.equal(f.said.length, 0);
  await reconciler.tickTenant(f.tenantId);
  assert.deepEqual(
    f.said.map((event) => event.type),
    ['call.hangup'],
  );
});

test('the calls of another node are not this one to judge', async () => {
  const f = await dial();
  f.line.exists = 'false';
  f.clock.ahead = CLICK_TO_CALL_LEG_WAIT_MS;
  const elsewhere = f.reconciler('fs-other');
  await elsewhere.tickTenant(f.tenantId);
  await elsewhere.tickTenant(f.tenantId);
  assert.equal(f.said.length, 0);
});

test('a dropped originate is reported at once, and as never run only when that is known', async () => {
  for (const known of [true, false]) {
    const f = await dial();
    f.line.exists = 'false';
    f.dropped.add(f.leg);
    if (known) f.neverRun.add(f.leg);
    await f.reconciler().tickTenant(f.tenantId);
    assert.deepEqual(
      f.said.map((event) => [event.type, event.payload.originateNotRun]),
      [['call.hangup', known ? true : undefined]],
    );
  }
});

test('the leg of a failed originate is read from the argument of its job', () => {
  const leg = randomUUID();
  assert.equal(
    failedOriginationUuid(`{origination_uuid=${leg},dcontact_tenant_id=x}user/1000@d &park()`),
    leg,
  );
  assert.equal(failedOriginationUuid('user/1000@d &park()'), undefined);
  assert.equal(failedOriginationUuid(undefined), undefined);
});
