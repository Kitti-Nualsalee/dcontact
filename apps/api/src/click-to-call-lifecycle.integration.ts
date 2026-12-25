/**
 * #1359 the click-to-call interaction follows its call, on real Postgres with the app role (`dcontact_app`, RLS):
 * the real enqueue creates the work, telephony events and the sweep move it, and the Agent is free again after it.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { InboundVoiceRouter } from '@d-contact/router';
import { ContactGovernanceService } from '@d-contact/contact-governance';
import {
  VoiceOriginateDispatcher,
  VoiceOriginateEnqueuer,
  VoiceOriginateOutcomeProcessor,
  VoiceTelephonyOutcomeHandler,
} from '@d-contact/delivery';
import { AgentWorkspaceController } from './agent-workspace-api.js';
import { ClickToCallLifecycle } from './click-to-call-lifecycle.js';
import { voiceDeliveryEventHandler } from './voice-delivery-events.js';
import { WorkSessionError, WorkSessionLeases } from './work-session.js';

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

const NUMBER = '1990';

async function setup(
  initialState: 'AVAILABLE' | 'BREAK' = 'AVAILABLE',
  /** the real service where the state of the reservation matters */
  governance?: ContactGovernanceService,
) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const contactId = randomUUID();
  const identityId = randomUUID();
  const leaseId = randomUUID();
  const slug = `c2cl-${tenantId.slice(0, 8)}`;
  await owner.tenant.create({
    data: { id: tenantId, name: slug, slug, sipDomain: `${tenantId}.c2cl.test` },
  });
  await owner.user.create({
    data: {
      id: userId,
      tenantId,
      role: 'AGENT',
      email: `${userId}@c2cl.test`,
      passwordHash: 'test',
      displayName: 'Agent',
      extension: '1001',
    },
  });
  await owner.contact.create({ data: { id: contactId, tenantId, displayName: 'Test customer' } });
  await owner.contactIdentity.create({
    data: { id: identityId, tenantId, contactId, type: 'PHONE', value: NUMBER },
  });
  await owner.agentWorkSessionLease.create({
    data: {
      id: leaseId,
      tenantId,
      userId,
      surface: 'embedded',
      hostOrigin: 'https://crm.example.test',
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
      sipDomain: `${tenantId}.c2cl.test`,
      telephonyNodeId: 'fs-local',
      a1Hash: '0123456789abcdef0123456789abcdef',
      issuedAt: new Date(),
    },
  });
  await owner.agentStateLog.create({
    data: {
      tenantId,
      userId,
      state: initialState,
      reason: 'test',
      startedAt: new Date(Date.now() - 60_000),
    },
  });
  const enqueuer = new VoiceOriginateEnqueuer(
    application,
    governance ??
      ({
        claimReservationForDelivery: async () => ({ leaseVersion: 1 }),
        releaseBeforeSubmit: async () => undefined,
      } as never),
    {
      enabled: true,
      rollout: {
        evaluate: async () => ({ status: 'ALLOWED', state: 'SANDBOX', replay: false }),
        authorize: async () => ({ status: 'ALLOWED', state: 'SANDBOX', replay: false }),
      },
    },
  );
  /** presses dial: a durable originate whose command is on its way */
  const dial = async () => {
    const actionKey = `c2cl-${randomUUID()}`;
    const reservationId = randomUUID();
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
    const result = await enqueuer.enqueue({
      tenantId,
      userId,
      leaseId,
      actionKey,
      reservationId,
      contactId,
      identityId,
      correlationId: 'c2cl',
    });
    if (result.status !== 'QUEUED') return { result };
    const originate = await owner.dlVoiceOriginate.findFirstOrThrow({
      where: { tenantId, deliveryId: result.deliveryId },
    });
    return { result, originate };
  };
  const call = async () => {
    const { originate } = await dial();
    assert.ok(originate);
    const event = (
      type: string,
      {
        callUuid = originate.originationUuid,
        at = new Date(),
        recovered = false,
        bridgeCause,
      }: { callUuid?: string; at?: Date; recovered?: boolean; bridgeCause?: string } = {},
    ) => ({
      type,
      tenantId,
      occurredAt: at.toISOString(),
      payload: {
        deliveryId: originate.deliveryId,
        callUuid,
        ...(recovered ? { recovered } : {}),
        ...(bridgeCause ? { bridgeCause } : {}),
      },
    });
    const delivered = () =>
      owner.dlVoiceOriginate.updateMany({
        where: { tenantId, deliveryId: originate.deliveryId },
        data: { state: 'SETTLED', outcome: 'DELIVERED' },
      });
    return {
      originate,
      interactionId: originate.interactionId,
      event,
      delivered,
      interaction: () =>
        owner.interaction.findUniqueOrThrow({ where: { id: originate.interactionId } }),
    };
  };

  const cancelled: string[] = [];
  const broker = { up: true };
  const lifecycle = (now?: () => Date) =>
    new ClickToCallLifecycle(application, {
      ...(now ? { now } : {}),
      publisher: {
        publish: async ({ command }) => {
          if (!broker.up) throw new Error('broker unavailable');
          cancelled.push(command.callUuid);
        },
      },
    });
  const agentState = async () =>
    (
      await owner.agentStateLog.findFirstOrThrow({
        where: { tenantId, userId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      })
    ).state;
  const controller = new AgentWorkspaceController(application, {} as never);
  const request = { gatewayIdentity: { tenantId, userId }, correlationId: 'c2cl' } as never;
  const wrapUp = (interactionId: string) =>
    controller.submitWrapup(request, interactionId, {
      disposition: 'CUSTOMER_ASSISTED',
      commandId: randomUUID(),
    });
  const snapshot = () => controller.snapshot(request);
  const dialOutcome = (interactionId: string, agentId = userId) =>
    controller.dialOutcome(
      { gatewayIdentity: { tenantId, userId: agentId }, correlationId: 'c2cl' } as never,
      interactionId,
    );
  return {
    tenantId,
    userId,
    dial,
    call,
    lifecycle,
    broker,
    cancelled,
    leaseId,
    contactId,
    agentState,
    wrapUp,
    snapshot,
    dialOutcome,
  };
}

const later = (ms: number) => () => new Date(Date.now() + ms);

test('dialling, answered, hung up, wrapped up: the interaction and the Agent follow the call', async () => {
  const context = await setup();
  const c = await context.call();
  const lifecycle = context.lifecycle();
  assert.equal((await c.interaction()).state, 'ASSIGNED');
  assert.equal(await context.agentState(), 'RESERVED');
  const dialling = await context.snapshot();
  assert.equal(dialling.interaction?.caller, NUMBER);
  assert.equal(dialling.interaction?.direction, 'OUTBOUND');
  assert.equal((dialling.interaction as { clickToCall?: boolean }).clickToCall, true);

  await lifecycle.handle(c.event('call.created'));
  assert.equal((await c.interaction()).state, 'ASSIGNED');
  await lifecycle.handle(c.event('call.answered'));
  const active = await c.interaction();
  assert.equal(active.state, 'ACTIVE');
  assert.ok(active.answeredAt);
  assert.equal(await context.agentState(), 'BUSY');
  // another instance, as after a restart, finishes the call
  await context.lifecycle().handle(c.event('call.hangup'));
  const ended = await c.interaction();
  assert.equal(ended.state, 'WRAPUP');
  assert.ok(ended.endedAt);
  assert.equal(await context.agentState(), 'ACW');
  assert.equal((await context.snapshot()).interaction?.state, 'WRAPUP');

  await context.wrapUp(c.interactionId);
  assert.equal((await c.interaction()).state, 'COMPLETED');
  assert.equal(await context.agentState(), 'AVAILABLE');
});

test('a call that ends unanswered (no answer, busy, rejected) is ABANDONED and frees the Agent', async () => {
  const context = await setup();
  const c = await context.call();
  await context.lifecycle().handle(c.event('call.hangup'));
  assert.equal((await c.interaction()).state, 'ABANDONED');
  assert.equal(await context.agentState(), 'AVAILABLE');
  assert.equal((await context.snapshot()).interaction, null);
  assert.ok((await context.dial()).originate, 'the Agent can dial again');
});

test('the Agent can read why the customer was not connected, and only their own ended dial', async () => {
  const context = await setup();
  for (const [bridgeCause, outcome] of [
    ['NO_ANSWER', 'NO_ANSWER'],
    ['ALLOTTED_TIMEOUT', 'NO_ANSWER'],
    ['USER_BUSY', 'BUSY'],
    ['UNALLOCATED_NUMBER', 'UNREACHABLE'],
    ['ORIGINATOR_CANCEL', 'CANCELLED'],
    // may be the route or the carrier: nothing is claimed about the customer
    ['CALL_REJECTED', null],
    ['constructor', null],
    [undefined, null],
  ] as const) {
    const c = await context.call();
    await assert.rejects(context.dialOutcome(c.interactionId), { status: 404 }, 'still dialling');
    await context.lifecycle().handle(c.event('call.hangup', { bridgeCause }));
    assert.deepEqual(await context.dialOutcome(c.interactionId), { outcome }, bridgeCause);
    await assert.rejects(context.dialOutcome(c.interactionId, randomUUID()), { status: 404 });
  }
  const answered = await context.call();
  await context.lifecycle().handle(answered.event('call.answered'));
  await context
    .lifecycle()
    .handle(answered.event('call.hangup', { bridgeCause: 'ORIGINATOR_CANCEL' }));
  assert.equal((await answered.interaction()).state, 'WRAPUP');
  await assert.rejects(context.dialOutcome(answered.interactionId), { status: 404 });
});

test('duplicate and out-of-order events change nothing, and another leg is not this call', async () => {
  const context = await setup();
  const c = await context.call();
  const lifecycle = context.lifecycle();
  await lifecycle.handle(c.event('call.answered', { callUuid: randomUUID() }));
  await lifecycle.handle({ ...c.event('call.answered'), tenantId: randomUUID() });
  assert.equal((await c.interaction()).state, 'ASSIGNED');

  await lifecycle.handle(c.event('call.answered'));
  await lifecycle.handle(c.event('call.answered'));
  await lifecycle.handle(c.event('call.hangup'));
  await lifecycle.handle(c.event('call.hangup'));
  await lifecycle.handle(c.event('call.answered'));
  assert.equal((await c.interaction()).state, 'WRAPUP');
  const types = (
    await owner.interactionEvent.findMany({ where: { interactionId: c.interactionId } })
  ).map((row) => row.type);
  assert.equal(types.filter((type) => type === 'interaction.answered').length, 1);
  assert.equal(types.filter((type) => type === 'interaction.ended').length, 1);
});

test('time alone ends nothing: only Telephony can say that a leg is gone', async () => {
  const context = await setup();
  const dialling = await context.call();
  const years = context.lifecycle(later(1_000 * 24 * 60 * 60_000));
  assert.equal(await years.sweepTenant(context.tenantId), 0);
  assert.equal((await dialling.interaction()).state, 'ASSIGNED');
  await years.handle(dialling.event('call.answered'));
  assert.equal(await years.sweepTenant(context.tenantId), 0);
  assert.equal((await dialling.interaction()).state, 'ACTIVE');
  assert.deepEqual(context.cancelled, []);
});

test('an originate settled without an answer is closed by the next sweep', async () => {
  const context = await setup();
  const c = await context.call();
  await owner.dlVoiceOriginate.updateMany({
    where: { tenantId: context.tenantId },
    data: { state: 'SETTLED' },
  });
  // the loop's own entry: every tenant, listed and read with the app role
  assert.ok((await context.lifecycle().sweep()) >= 1);
  assert.equal((await c.interaction()).state, 'ABANDONED');
  assert.equal(await context.agentState(), 'AVAILABLE');
});

test('a lost answered event of a live call makes it ACTIVE at the time the line answered', async () => {
  const context = await setup();
  const c = await context.call();
  const at = new Date(Date.now() - 600_000);
  await context.lifecycle().handle(c.event('call.answered', { at, recovered: true }));
  const row = await c.interaction();
  assert.equal(row.state, 'ACTIVE');
  assert.equal(row.answeredAt?.toISOString(), at.toISOString());
});

test('a lost hangup ends an ACTIVE call without claiming talk time', async () => {
  const context = await setup();
  const c = await context.call();
  const at = new Date(Date.now() - 600_000);
  await context.lifecycle().handle(c.event('call.answered', { at }));
  await context.lifecycle().handle(c.event('call.hangup', { recovered: true }));
  const row = await c.interaction();
  assert.equal(row.state, 'WRAPUP');
  assert.equal(row.endedAt?.toISOString(), at.toISOString());
  assert.equal(await context.agentState(), 'ACW');
});

test('a hangup that did arrive keeps its own time', async () => {
  const context = await setup();
  const c = await context.call();
  const answered = new Date(Date.now() - 600_000);
  const hungUp = new Date(answered.getTime() + 90_000);
  await context.lifecycle().handle(c.event('call.answered', { at: answered }));
  await context.lifecycle().handle(c.event('call.hangup', { at: hungUp }));
  const row = await c.interaction();
  assert.equal(row.answeredAt?.toISOString(), answered.toISOString());
  assert.equal(row.endedAt?.toISOString(), hungUp.toISOString());
});

test('work stuck in ASSIGNED after an answered call goes to one wrap-up, attributed', async () => {
  const context = await setup();
  const c = await context.call();
  await c.delivered();
  assert.equal(await context.lifecycle().sweepTenant(context.tenantId), 0);
  await context.lifecycle().handle(c.event('call.hangup', { recovered: true }));
  const row = await c.interaction();
  assert.equal(row.state, 'WRAPUP');
  assert.equal(row.endedAt?.toISOString(), row.answeredAt?.toISOString());
  assert.equal(await context.agentState(), 'ACW');
  const [attribution] = await owner.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) AS count FROM voice_interaction_handling_attributions
    WHERE interaction_id = ${c.interactionId}::uuid`;
  assert.equal(attribution?.count, 1n);
  await context.wrapUp(c.interactionId);
  assert.equal(await context.agentState(), 'AVAILABLE');
});

test('closing the work of an Agent who is Offline does not bring them back', async () => {
  const context = await setup();
  const c = await context.call();
  await context.lifecycle().handle(c.event('call.answered'));
  await owner.agentStateLog.create({
    data: {
      tenantId: context.tenantId,
      userId: context.userId,
      state: 'OFFLINE',
      reason: 'test',
      startedAt: new Date(),
    },
  });
  await context.lifecycle().handle(c.event('call.hangup', { recovered: true }));
  assert.equal((await c.interaction()).state, 'WRAPUP');
  assert.equal(await context.agentState(), 'OFFLINE');
  await context.wrapUp(c.interactionId);
  assert.equal(await context.agentState(), 'BREAK');
});

test('hang up only asks: the records follow the leg, and a request that cannot be sent fails', async () => {
  const context = await setup();
  const lifecycle = context.lifecycle();
  const c = await context.call();
  const mine = {
    tenantId: context.tenantId,
    agentId: context.userId,
    interactionId: c.interactionId,
  };
  assert.equal(await lifecycle.hangUp({ ...mine, agentId: randomUUID() }), 'NOT_CLICK_TO_CALL');
  context.broker.up = false;
  await assert.rejects(lifecycle.hangUp(mine), /broker unavailable/);
  assert.equal((await c.interaction()).state, 'ASSIGNED');
  context.broker.up = true;
  assert.equal(await lifecycle.hangUp(mine), 'ENDED');
  assert.equal(await lifecycle.hangUp(mine), 'ENDED');
  assert.equal((await c.interaction()).state, 'ASSIGNED');
  await lifecycle.handle(c.event('call.hangup'));
  assert.equal((await c.interaction()).state, 'ABANDONED');
  assert.equal(await lifecycle.hangUp(mine), 'NOT_ACTIVE');
  assert.deepEqual(context.cancelled, [c.originate.originationUuid, c.originate.originationUuid]);
});

test('a dial in progress is not moved, released or requeued with the work session', async () => {
  const context = await setup();
  const c = await context.call();
  const actor = { tenantId: context.tenantId, userId: context.userId };
  const busy = (error: unknown) =>
    error instanceof WorkSessionError && error.code === 'WORK_SESSION_BUSY';
  const leases = new WorkSessionLeases(application, {});
  await assert.rejects(
    leases.takeover(
      actor,
      { surface: 'workspace', hostOrigin: null, expectedLeaseId: context.leaseId },
      'c2cl',
    ),
    busy,
  );
  await assert.rejects(leases.release(actor, context.leaseId, 'c2cl'), busy);
  // the lease runs out: a heartbeat still finds the work, and the sweep leaves the lease
  const expired = new WorkSessionLeases(application, { now: later(24 * 60 * 60_000) });
  await expired.sweep();
  assert.equal((await expired.heartbeat(actor, context.leaseId)).status, 'ACTIVE');
  // a forced sign-out (account switched off) waits for the work too
  await owner.user.update({ where: { id: context.userId }, data: { isActive: false } });
  assert.equal((await leases.heartbeat(actor, context.leaseId)).status, 'REVOKED');
  const lease = await owner.agentWorkSessionLease.findUniqueOrThrow({
    where: { id: context.leaseId },
  });
  assert.equal(lease.releasedAt, null);
  const row = await c.interaction();
  assert.equal(row.state, 'ASSIGNED');
  assert.equal(row.agentId, context.userId);
  await context.lifecycle().handle(c.event('call.hangup'));
  assert.equal((await c.interaction()).state, 'ABANDONED');
});

test('the hangup event and the sweep arriving together close the dial once', async () => {
  const context = await setup();
  const c = await context.call();
  await owner.dlVoiceOriginate.updateMany({
    where: { tenantId: context.tenantId },
    data: { state: 'SETTLED', outcome: 'DELIVERY_FAILED' },
  });
  await Promise.all([
    context.lifecycle().sweepTenant(context.tenantId),
    context.lifecycle().handle(c.event('call.hangup')),
    context.lifecycle().sweepTenant(context.tenantId),
  ]);
  assert.equal(
    await owner.interactionEvent.count({
      where: { interactionId: c.interactionId, type: 'interaction.abandoned' },
    }),
    1,
  );
  assert.equal(await context.agentState(), 'AVAILABLE');
});

test('a dial and an inbound offer at the same moment never give one Agent two calls', async () => {
  for (let round = 0; round < 5; round += 1) {
    const context = await setup();
    const queueId = randomUUID();
    await owner.queue.create({
      data: { id: queueId, tenantId: context.tenantId, name: 'Voice', channels: ['VOICE'] },
    });
    await owner.voiceDestination.create({
      data: { tenantId: context.tenantId, destination: '2000', queueId },
    });
    const router = new InboundVoiceRouter(application, {
      publish: async () => undefined,
      eventId: () => randomUUID(),
      now: () => new Date().toISOString(),
    });
    const callUuid = randomUUID();
    await Promise.all([
      context.dial(),
      router.handle({
        eventId: randomUUID(),
        type: 'call.created',
        tenantId: context.tenantId,
        occurredAt: new Date().toISOString(),
        correlationId: callUuid,
        orderingKey: callUuid,
        payload: {
          callUuid,
          vendor: 'freeswitch',
          telephonyNodeId: 'fs-local',
          caller: '1002',
          destination: '2000',
        },
      }),
    ]);
    assert.equal(
      await owner.interaction.count({
        where: {
          tenantId: context.tenantId,
          agentId: context.userId,
          state: { in: ['ASSIGNED', 'ACTIVE', 'WRAPUP'] },
        },
      }),
      1,
    );
  }
});

test('an Agent a colleague is consulting cannot dial', async () => {
  const context = await setup();
  const colleague = randomUUID();
  await owner.user.create({
    data: {
      id: colleague,
      tenantId: context.tenantId,
      role: 'AGENT',
      email: `${colleague}@c2cl.test`,
      passwordHash: 'test',
      displayName: 'Colleague',
    },
  });
  const queueId = randomUUID();
  await owner.queue.create({
    data: { id: queueId, tenantId: context.tenantId, name: 'Voice', channels: ['VOICE'] },
  });
  const theirs = await owner.interaction.create({
    data: {
      tenantId: context.tenantId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
      agentId: colleague,
      queueId,
    },
  });
  await owner.$executeRaw`
    INSERT INTO voice_managed_calls (tenant_id, interaction_id, telephony_node_id, call_uuid, preanswer_deadline)
    VALUES (${context.tenantId}::uuid, ${theirs.id}::uuid, 'fs-local', ${randomUUID()},
      clock_timestamp() + interval '1 minute')`;
  await owner.voiceTransfer.create({
    data: {
      tenantId: context.tenantId,
      id: randomUUID(),
      fromInteractionId: theirs.id,
      kind: 'CONSULT',
      status: 'REQUESTED',
      requestedByAgentId: colleague,
      targetAgentId: context.userId,
    },
  });
  assert.equal((await context.dial()).result.status, 'UNAVAILABLE');
});

test('an Agent with a call or wrap-up in hand cannot dial another', async () => {
  const context = await setup();
  await context.call();
  assert.deepEqual((await context.dial()).result, {
    status: 'UNAVAILABLE',
    reasonCode: 'VOICE_AGENT_BUSY',
    reservationReleased: true,
  });
});

test('an Agent who dialled while Not Ready stays Not Ready, answered or not', async () => {
  const context = await setup('BREAK');
  const missed = await context.call();
  await context.lifecycle().handle(missed.event('call.hangup'));
  assert.equal(await context.agentState(), 'BREAK');

  const c = await context.call();
  await context.lifecycle().handle(c.event('call.answered'));
  await context.lifecycle().handle(c.event('call.hangup'));
  await context.wrapUp(c.interactionId);
  assert.equal(await context.agentState(), 'BREAK');
});

/** a dial with the real Contact Governance, submitted to Telephony, and the consumer of main.ts for its events */
async function submitted() {
  const governance = new ContactGovernanceService(application);
  const context = await setup('AVAILABLE', governance);
  const c = await context.call();
  const { tenantId } = context;
  const { deliveryId } = c.originate;
  const allowed = async () => ({ status: 'ALLOWED', state: 'SANDBOX', replay: false }) as const;
  const dispatched = await new VoiceOriginateDispatcher(
    application,
    governance,
    { publish: async () => undefined },
    { enabled: true, rollout: { evaluate: allowed, authorize: allowed } },
  ).dispatch({ tenantId, deliveryId, correlationId: 'c2cl-dispatch' });
  assert.equal(dispatched.status, 'PUBLISHED');
  const outbox = () => owner.dlOutboxEntry.findFirstOrThrow({ where: { tenantId, deliveryId } });
  const { providerRequestKey, reservationId } = await outbox();
  const logged: unknown[] = [];
  const handle = voiceDeliveryEventHandler({
    lifecycle: context.lifecycle(),
    outcomes: new VoiceTelephonyOutcomeHandler(
      new VoiceOriginateOutcomeProcessor(application, governance),
    ),
    log: (message, detail) => void logged.push({ message, ...detail }),
  });
  const event = (type: string, extra: { recovered?: boolean; originateNotRun?: boolean } = {}) => {
    const base = c.event(type, extra);
    return {
      ...base,
      eventId: randomUUID(),
      correlationId: c.originate.originationUuid,
      payload: { ...base.payload, ...extra, providerRequestKey },
    };
  };
  const reservation = () => owner.cgReservation.findUniqueOrThrow({ where: { id: reservationId } });
  return { context, c, handle, event, outbox, reservation, logged };
}

test('a hangup of a delivery never accepted does not stop the events behind it', async () => {
  const unknown = await submitted();
  await unknown.handle(unknown.event('call.hangup', { recovered: true }));
  assert.equal((await unknown.c.interaction()).state, 'ABANDONED');
  // whether the customer was called is unknown: nothing is settled or released
  assert.equal((await unknown.outbox()).state, 'SUBMITTING');
  assert.equal((await unknown.reservation()).settlementStatus !== 'SETTLED', true);

  const next = await submitted();
  await next.handle(next.event('call.created'));
  await next.handle(next.event('call.answered'));
  assert.equal((await next.c.interaction()).state, 'ACTIVE');
  assert.equal((await next.outbox()).outcome, 'DELIVERED');
});

test('an originate known never run is a rejection, not a failed delivery', async () => {
  const f = await submitted();
  await f.handle(f.event('call.hangup', { recovered: true, originateNotRun: true }));
  assert.equal((await f.c.interaction()).state, 'ABANDONED');
  const settled = await f.outbox();
  assert.deepEqual([settled.state, settled.outcome], ['SETTLED', 'PROVIDER_REJECTED']);
  assert.equal((await f.reservation()).state, 'RELEASED');
  assert.equal(f.logged.length, 0);
});

test('an outcome the reservation refuses is logged by identifiers and passed over', async () => {
  const f = await submitted();
  // a cancel was asked for before the provider was heard from
  await owner.dlOutboxEntry.updateMany({
    where: { tenantId: f.context.tenantId, deliveryId: f.c.originate.deliveryId },
    data: { state: 'RECONCILING' },
  });
  await f.handle(f.event('call.hangup'));
  assert.equal((await f.outbox()).state, 'RECONCILING');
  assert.equal(f.logged.length, 1);
  assert.equal((f.logged[0] as { code: string }).code, 'DELIVERY_RECONCILIATION_REQUIRED');
  assert.ok(!JSON.stringify(f.logged).includes(`"${NUMBER}"`));
});

test('a delivered call whose interaction stayed ASSIGNED goes to wrap-up', async () => {
  const f = await submitted();
  await f.handle(f.event('call.created'));
  // the API of before #1359 settled the delivery and left the interaction alone
  const before = new VoiceTelephonyOutcomeHandler(
    new VoiceOriginateOutcomeProcessor(application, new ContactGovernanceService(application)),
  );
  await before.handle(f.event('call.answered'));
  assert.equal((await f.outbox()).state, 'SETTLED');
  assert.equal((await f.c.interaction()).state, 'ASSIGNED');

  await f.handle(f.event('call.hangup', { recovered: true }));
  assert.equal((await f.c.interaction()).state, 'WRAPUP');
  assert.equal((await f.outbox()).outcome, 'DELIVERED');
  assert.equal(f.logged.length, 0);
});

test('a failure that may pass is thrown so that the event is read again', async () => {
  const handle = voiceDeliveryEventHandler({
    lifecycle: { handle: async () => undefined },
    outcomes: {
      handle: async () => {
        throw new Error('database unavailable');
      },
    },
  });
  await assert.rejects(
    handle({
      eventId: 'e',
      type: 'call.hangup',
      tenantId: 't',
      occurredAt: new Date().toISOString(),
      correlationId: 'c',
      payload: { callUuid: 'u', deliveryId: 'd' },
    }),
    /database unavailable/,
  );
});
