/**
 * #1359 the click-to-call interaction follows its call, on real Postgres with the app role (`dcontact_app`, RLS):
 * the real enqueue creates the work, telephony events and the sweep move it, and the Agent is free again after it.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { VoiceOriginateEnqueuer } from '@d-contact/delivery';
import { AgentWorkspaceController } from './agent-workspace-api.js';
import {
  CLICK_TO_CALL_DIAL_TIMEOUT_MS,
  CLICK_TO_CALL_MAX_CALL_MS,
  ClickToCallLifecycle,
} from './click-to-call-lifecycle.js';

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

async function setup(initialState: 'AVAILABLE' | 'BREAK' = 'AVAILABLE') {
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
    {
      claimReservationForDelivery: async () => ({ leaseVersion: 1 }),
      releaseBeforeSubmit: async () => undefined,
    } as never,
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
    const event = (type: string, callUuid = originate.originationUuid) => ({
      type,
      tenantId,
      payload: { deliveryId: originate.deliveryId, callUuid },
    });
    return {
      originate,
      interactionId: originate.interactionId,
      event,
      interaction: () =>
        owner.interaction.findUniqueOrThrow({ where: { id: originate.interactionId } }),
    };
  };

  const cancelled: string[] = [];
  const lifecycle = (now?: () => Date) =>
    new ClickToCallLifecycle(application, {
      ...(now ? { now } : {}),
      publisher: { publish: async ({ command }) => void cancelled.push(command.callUuid) },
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
  return {
    tenantId,
    userId,
    dial,
    call,
    lifecycle,
    cancelled,
    agentState,
    wrapUp,
    snapshot,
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

test('duplicate and out-of-order events change nothing, and another leg is not this call', async () => {
  const context = await setup();
  const c = await context.call();
  const lifecycle = context.lifecycle();
  await lifecycle.handle(c.event('call.answered', randomUUID()));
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

test('no event at all (refused or lost originate): the sweep abandons it after the dial timeout', async () => {
  const context = await setup();
  const c = await context.call();
  assert.equal(await context.lifecycle().sweepTenant(context.tenantId), 0);
  assert.equal((await c.interaction()).state, 'ASSIGNED');

  const overdue = context.lifecycle(later(CLICK_TO_CALL_DIAL_TIMEOUT_MS));
  assert.equal(await overdue.sweepTenant(context.tenantId), 1);
  assert.equal(await overdue.sweepTenant(context.tenantId), 0);
  assert.equal((await c.interaction()).state, 'ABANDONED');
  assert.equal(await context.agentState(), 'AVAILABLE');
  assert.deepEqual(context.cancelled, [c.originate.originationUuid]);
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
  // other tenants in the database may have overdue legs of their own; this one is already over
  assert.equal(context.cancelled.includes(c.originate.originationUuid), false);
});

test('work stuck in ASSIGNED after an answered call goes to wrap-up', async () => {
  const context = await setup();
  const c = await context.call();
  await owner.dlVoiceOriginate.updateMany({
    where: { tenantId: context.tenantId },
    data: { state: 'SETTLED', outcome: 'DELIVERED' },
  });
  const lifecycle = context.lifecycle(later(CLICK_TO_CALL_DIAL_TIMEOUT_MS));
  assert.equal(await lifecycle.sweepTenant(context.tenantId), 1);
  const row = await c.interaction();
  assert.equal(row.state, 'WRAPUP');
  assert.ok(row.answeredAt);
  assert.equal(await context.agentState(), 'ACW');
  assert.deepEqual(context.cancelled, []);
  await context.wrapUp(c.interactionId);
  assert.equal(await context.agentState(), 'AVAILABLE');
});

test('an ACTIVE call whose hangup never came ends after the longest call allowed', async () => {
  const context = await setup();
  const c = await context.call();
  await context.lifecycle().handle(c.event('call.answered'));
  assert.equal(
    await context.lifecycle(later(CLICK_TO_CALL_DIAL_TIMEOUT_MS)).sweepTenant(context.tenantId),
    0,
  );
  assert.equal(
    await context.lifecycle(later(CLICK_TO_CALL_MAX_CALL_MS)).sweepTenant(context.tenantId),
    1,
  );
  assert.equal((await c.interaction()).state, 'WRAPUP');
  assert.deepEqual(context.cancelled, [c.originate.originationUuid]);
});

test('the Agent hangs up while dialling or talking; only their own click-to-call', async () => {
  const context = await setup();
  const lifecycle = context.lifecycle();
  const dialling = await context.call();
  const mine = { tenantId: context.tenantId, agentId: context.userId };
  assert.equal(
    await lifecycle.hangUp({
      ...mine,
      agentId: randomUUID(),
      interactionId: dialling.interactionId,
    }),
    'NOT_CLICK_TO_CALL',
  );
  assert.equal(await lifecycle.hangUp({ ...mine, interactionId: dialling.interactionId }), 'ENDED');
  assert.equal((await dialling.interaction()).state, 'ABANDONED');
  assert.equal(
    await lifecycle.hangUp({ ...mine, interactionId: dialling.interactionId }),
    'NOT_ACTIVE',
  );

  const talking = await context.call();
  await lifecycle.handle(talking.event('call.answered'));
  assert.equal(await lifecycle.hangUp({ ...mine, interactionId: talking.interactionId }), 'ENDED');
  assert.equal((await talking.interaction()).state, 'WRAPUP');
  assert.deepEqual(context.cancelled, [
    dialling.originate.originationUuid,
    talking.originate.originationUuid,
  ]);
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
