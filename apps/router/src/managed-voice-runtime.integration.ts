import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { type Prisma, PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { WAITING_TOKEN } from './managed-voice-flow.js';
import { ManagedVoiceRuntime } from './managed-voice-runtime.js';
import type {
  ManagedVoiceDirectCommand,
  ManagedVoiceDirectPort,
  ManagedVoiceEvent,
} from './managed-voice-contracts.js';

async function handleAndFlush(runtime: ManagedVoiceRuntime, event: ManagedVoiceEvent) {
  const result = await runtime.handle(event);
  await runtime.flushCommands(event.tenantId, event.telephonyNodeId);
  return result;
}

async function tickAndFlush(runtime: ManagedVoiceRuntime, tenantId: string, nodeId: string) {
  await runtime.tick(tenantId, nodeId);
  await runtime.flushCommands(tenantId, nodeId);
}

async function fixture(enteredAgo = 0, agents = 2, missingLegMs = 0) {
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
  const tenantId = randomUUID(),
    teamId = randomUUID(),
    queueId = randomUUID(),
    skillId = randomUUID(),
    destinationId = randomUUID(),
    callUuid = randomUUID();
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: 'Managed runtime test',
      slug: `managed-${tenantId}`,
      sipDomain: `${tenantId}.test`,
    },
  });
  await owner.team.create({ data: { id: teamId, tenantId, name: 'Routing' } });
  await owner.queue.create({
    data: {
      id: queueId,
      tenantId,
      teamId,
      name: 'Managed',
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
    },
  });
  await owner.skill.create({
    data: {
      id: skillId,
      tenantId,
      teamId,
      code: 'ROUTING',
      name: 'Routing',
      voiceConfigVersion: 1,
    },
  });
  await owner.queueSkill.create({ data: { tenantId, queueId, skillId, minLevel: 1 } });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${queueId}::uuid)`;
  await owner.voiceDestination.create({
    data: { id: destinationId, tenantId, queueId, destination: '2000' },
  });
  await owner.$executeRaw`INSERT INTO tenant_voice_provisioning_policies(tenant_id,revision,source_kind,accounts_limit,agents_limit,voice_queues_limit,skills_limit,approved_by_operator_subject,approved_at,approval_ref,reason,destination_pool)
    VALUES(${tenantId}::uuid,1,'UAT_EXPLICIT',10,10,10,10,'test',clock_timestamp(),'test','test',${JSON.stringify([{ destinationId, telephonyNodeId: 'fs-test' }])}::jsonb)`;
  for (let index = 0; index < agents; index++) {
    const id = randomUUID();
    await owner.user.create({
      data: {
        id,
        tenantId,
        teamId,
        role: 'AGENT',
        displayName: 'Agent',
        email: `${id}@test.invalid`,
        passwordHash: 'unused',
        extension: `100${index}`,
      },
    });
    await owner.agentSkill.create({ data: { tenantId, userId: id, skillId, level: 1 } });
    await owner.agentStateLog.create({ data: { tenantId, userId: id, state: 'AVAILABLE' } });
  }
  if (enteredAgo) {
    const interaction = await owner.interaction.create({
      data: { tenantId, queueId, channel: 'VOICE', direction: 'INBOUND', externalId: callUuid },
    });
    await owner.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,telephony_node_id,call_uuid,first_queue_entered_at,preanswer_deadline)
      SELECT ${tenantId}::uuid,${interaction.id}::uuid,'fs-test',${callUuid},stamp,stamp+interval '60 seconds' FROM (SELECT clock_timestamp()-${enteredAgo}*interval '1 second' AS stamp) times`;
  }
  const event: ManagedVoiceEvent = {
    tenantId,
    telephonyNodeId: 'fs-test',
    callUuid,
    type: 'call.created',
    destination: '2000',
  };
  const commands: ManagedVoiceDirectCommand[] = [];
  const port: ManagedVoiceDirectPort = {
    readback: async () => ({ callerExists: true, blegExists: true }),
    execute: async (command) => {
      commands.push(command);
      return { confirmed: true };
    },
  };
  const dispatchApplication = new PrismaClient({
    datasources: {
      db: {
        url:
          process.env.APPLICATION_DATABASE_URL ??
          'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
      },
    },
  });
  const runtime = new ManagedVoiceRuntime(
    application,
    port,
    dispatchApplication,
    undefined,
    undefined,
    missingLegMs,
  );
  return {
    owner,
    application,
    dispatchApplication,
    tenantId,
    queueId,
    event,
    commands,
    port,
    runtime,
    close: async () => {
      await Promise.all([
        owner.$disconnect(),
        application.$disconnect(),
        dispatchApplication.$disconnect(),
      ]);
    },
  };
}

test('an offer carries the number that called in, also one stored before this version; other commands do not', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId } = context;
  const created = await handleAndFlush(runtime, { ...event, caller: '0810000004' });
  const offer = commands.find((command) => command.type === 'offer.create')!;
  assert.equal(offer.caller, '0810000004');
  // the stored command keeps the shape older versions wrote, so one that is still pending is sent the same way
  const [stored] = await owner.$queryRaw<{ payload: Record<string, unknown> }[]>`
    SELECT payload FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND id=${offer.commandId}::uuid`;
  assert.equal('caller' in stored!.payload, false);
  await handleAndFlush(runtime, {
    ...event,
    type: 'call.answered',
    agentId: offer.agentId,
    offerId: offer.offerId!,
    blegUuid: offer.blegUuid,
  });
  const bridge = commands.find((command) => command.type === 'call.bridge')!;
  assert.equal(bridge.interactionId, created!.interactionId);
  assert.equal('caller' in bridge, false);
});

test('#1327 a blocked caller gets no work: no interaction, no Agent, and the rule counts the call', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId } = context;
  const rule = (kind: string, value: string, effect: string) =>
    owner.inboundBlockRule.create({
      data: { tenantId, kind, value, effect, reason: 'test', createdByUserId: randomUUID() },
    });
  await rule('PREFIX', '+6690', 'BLOCK');
  await rule('NUMBER', '+66900000001', 'ALLOW');
  assert.equal(await runtime.handle({ ...event, caller: '0900000002' }), null);
  assert.equal(await owner.interaction.count({ where: { tenantId } }), 0);
  assert.equal(commands.length, 0);
  const [blocked] = await owner.inboundBlockRule.findMany({ where: { tenantId, kind: 'PREFIX' } });
  assert.equal(blocked!.hitCount, 1);

  // the exception, and a caller no rule names, are served
  const served = { ...event, callUuid: randomUUID(), caller: '0900000001' };
  assert.notEqual(await handleAndFlush(runtime, served), null);
  assert.ok(commands.some((command) => command.type === 'offer.create'));
  assert.notEqual(
    await runtime.handle({ ...event, callUuid: randomUUID(), caller: '0810000001' }),
    null,
  );
});

test('an offer of a call without a caller number carries none', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  await handleAndFlush(context.runtime, context.event);
  const offer = context.commands.find((command) => command.type === 'offer.create')!;
  assert.equal('caller' in offer, false);
});

test('managed answer correlation, duplicate events, caller cancel and ACTIVE timer safety', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, commands, owner, application, tenantId } = context;
  const created = await handleAndFlush(runtime, event);
  assert.equal(created?.status, 'ASSIGNED');
  const offer = commands.find((command) => command.type === 'offer.create')!;
  assert.ok(offer.offerId);
  assert.ok(offer.blegUuid);
  const answer: ManagedVoiceEvent = {
    ...event,
    type: 'call.answered',
    agentId: offer.agentId,
    offerId: offer.offerId!,
    blegUuid: offer.blegUuid,
  };
  assert.equal(
    (await handleAndFlush(runtime, { ...answer, agentId: randomUUID() }))?.status,
    'ASSIGNED',
  );
  assert.equal(await handleAndFlush(runtime, { ...answer, tenantId: randomUUID() }), null);
  assert.equal((await handleAndFlush(runtime, answer))?.status, 'ACTIVE');
  await handleAndFlush(runtime, answer);
  await handleAndFlush(runtime, { ...answer, type: 'call.bridge' });
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(commands.filter((command) => command.type === 'call.bridge').length, 1);
  assert.equal(
    (await owner.interaction.findUniqueOrThrow({ where: { id: created!.interactionId } })).state,
    'ACTIVE',
  );
  await assert.rejects(
    withTenantDatabaseTransaction(application, tenantId, (transaction) =>
      transaction.interaction.update({
        where: { id: created!.interactionId },
        data: { state: 'ABANDONED' },
      }),
    ),
    /VOICE_CONFIG_V1_REQUIRED/,
  );
  // The customer hangs up after bridge: the reason is CALLER_HANGUP, and a later hangup does not change it
  await handleAndFlush(runtime, { ...event, type: 'call.hangup', hangupInitiator: 'caller' });
  await handleAndFlush(runtime, { ...event, type: 'call.hangup', hangupInitiator: 'agent' });
  // AM2.4: the queue does not transcribe, so the call asks for nothing
  assert.deepEqual(
    (
      await owner.interactionEvent.findFirstOrThrow({
        where: { tenantId: event.tenantId, type: 'interaction.ended' },
      })
    ).payload,
    { agentId: answer.agentId },
  );
  assert.equal(
    await owner.interactionEvent.count({ where: { tenantId, type: 'interaction.ended' } }),
    1,
  );
  const [terminal] = await owner.$queryRaw<{ reason: string }[]>`
    SELECT terminal_reason AS reason FROM voice_managed_calls
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${created!.interactionId}::uuid`;
  assert.equal(terminal.reason, 'CALLER_HANGUP');
  const managedTerminal = await owner.interactionEvent.findFirstOrThrow({
    where: {
      tenantId,
      interactionId: created!.interactionId,
      type: 'interaction.managed_terminal',
    },
  });
  assert.deepEqual(managedTerminal.payload, { reason: 'CALLER_HANGUP' });
  assert.equal(
    (await owner.interaction.findUniqueOrThrow({ where: { id: created!.interactionId } })).state,
    'WRAPUP',
  );
});

test('the terminal reason of a bridged call follows the hangup initiator from either leg', async (testContext) => {
  const cases: {
    leg: 'caller' | 'agent';
    hangupInitiator?: 'caller' | 'agent';
    reason: string;
  }[] = [
    // The Agent leg event can arrive first when the customer hangs up
    { leg: 'agent', hangupInitiator: 'caller', reason: 'CALLER_HANGUP' },
    { leg: 'agent', hangupInitiator: 'agent', reason: 'AGENT_HANGUP' },
    { leg: 'caller', hangupInitiator: 'agent', reason: 'AGENT_HANGUP' },
    // No initiator (older telephony or a switch-side end) keeps the previous reason
    { leg: 'caller', reason: 'AGENT_HANGUP' },
  ];
  for (const item of cases) {
    const context = await fixture();
    testContext.after(context.close);
    const { runtime, event, commands, owner, tenantId } = context;
    const created = await handleAndFlush(runtime, event);
    const offer = commands.find((command) => command.type === 'offer.create')!;
    const answer: ManagedVoiceEvent = {
      ...event,
      type: 'call.answered',
      agentId: offer.agentId,
      offerId: offer.offerId!,
      blegUuid: offer.blegUuid,
    };
    assert.equal((await handleAndFlush(runtime, answer))?.status, 'ACTIVE');
    const hangup: ManagedVoiceEvent =
      item.leg === 'agent'
        ? { ...answer, type: 'call.hangup', hangupInitiator: item.hangupInitiator }
        : { ...event, type: 'call.hangup', hangupInitiator: item.hangupInitiator };
    assert.equal((await handleAndFlush(runtime, hangup))?.status, 'WRAPUP');
    const [terminal] = await owner.$queryRaw<{ reason: string }[]>`
      SELECT terminal_reason AS reason FROM voice_managed_calls
      WHERE tenant_id=${tenantId}::uuid AND interaction_id=${created!.interactionId}::uuid`;
    assert.equal(terminal.reason, item.reason, JSON.stringify(item));
  }
});

test('#1100 the Agent ends an active managed call from Softphone control; others and non-managed calls are refused', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId } = context;
  const created = await handleAndFlush(runtime, event);
  const offer = commands.find((command) => command.type === 'offer.create')!;
  const interactionId = created!.interactionId;
  // ringing is not active yet
  assert.equal(
    await runtime.requestAgentHangup({ tenantId, interactionId, agentId: offer.agentId! }),
    'NOT_ACTIVE',
  );
  const answer: ManagedVoiceEvent = {
    ...event,
    type: 'call.answered',
    agentId: offer.agentId,
    offerId: offer.offerId!,
    blegUuid: offer.blegUuid,
  };
  assert.equal((await handleAndFlush(runtime, answer))?.status, 'ACTIVE');
  assert.equal(
    await runtime.requestAgentHangup({ tenantId, interactionId, agentId: randomUUID() }),
    'NOT_ACTIVE',
  );
  assert.equal(
    await runtime.requestAgentHangup({
      tenantId,
      interactionId: randomUUID(),
      agentId: offer.agentId!,
    }),
    'NOT_MANAGED',
  );
  assert.equal(
    await runtime.requestAgentHangup({ tenantId, interactionId, agentId: offer.agentId! }),
    'ENDED',
  );
  assert.equal(
    await runtime.requestAgentHangup({ tenantId, interactionId, agentId: offer.agentId! }),
    'NOT_ACTIVE',
  );
  assert.equal(
    (await owner.interaction.findUniqueOrThrow({ where: { id: interactionId } })).state,
    'WRAPUP',
  );
  const [terminal] = await owner.$queryRaw<{ reason: string }[]>`
    SELECT terminal_reason AS reason FROM voice_managed_calls
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid`;
  assert.equal(terminal.reason, 'AGENT_HANGUP');
  // the telephony node dispatches the hangup on its next flush
  await runtime.flushCommands(tenantId, event.telephonyNodeId);
  assert.equal(commands.filter((command) => command.type === 'call.hangup').length, 1);
});

test('a leg that is gone waits for its hangup event, which says who hung up', async (testContext) => {
  const talking = async (missingLegMs: number) => {
    const context = await fixture(0, 1, missingLegMs);
    testContext.after(context.close);
    const { runtime, event, commands, port, owner, tenantId } = context;
    const { interactionId } = (await handleAndFlush(runtime, event))!;
    const offer = commands.find((command) => command.type === 'offer.create')!;
    await handleAndFlush(runtime, {
      ...event,
      type: 'call.answered',
      agentId: offer.agentId,
      offerId: offer.offerId!,
      blegUuid: offer.blegUuid,
    });
    const line = { callerExists: true, blegExists: true };
    port.readback = async () => ({ ...line });
    return {
      runtime,
      event,
      line,
      flush: () => runtime.flushCommands(tenantId, event.telephonyNodeId),
      ended: async () => {
        const [row] = await owner.$queryRaw<{ state: string; reason: string | null }[]>`
          SELECT i.state::text AS state,c.terminal_reason AS reason FROM voice_managed_calls c
          JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
          WHERE c.tenant_id=${tenantId}::uuid AND c.interaction_id=${interactionId}::uuid`;
        return [row!.state, row!.reason];
      },
    };
  };

  // however often the legs are read before the event, the event decides
  const customer = await talking(60_000);
  Object.assign(customer.line, { callerExists: false });
  await customer.flush();
  Object.assign(customer.line, { blegExists: false });
  for (let reads = 0; reads < 3; reads++) await customer.flush();
  assert.deepEqual(await customer.ended(), ['ACTIVE', null]);
  await customer.runtime.handle({
    ...customer.event,
    type: 'call.hangup',
    hangupInitiator: 'caller',
  });
  assert.deepEqual(await customer.ended(), ['WRAPUP', 'CALLER_HANGUP']);

  // a lost event: the call still ends, but only once the same legs stayed away for the whole time
  const lost = await talking(400);
  Object.assign(lost.line, { callerExists: false, blegExists: false });
  await lost.flush();
  await delay(450);
  Object.assign(lost.line, { callerExists: true, blegExists: true });
  await lost.flush();
  Object.assign(lost.line, { callerExists: false, blegExists: false });
  await lost.flush();
  assert.deepEqual(await lost.ended(), ['ACTIVE', null]);
  await delay(450);
  await lost.flush();
  assert.deepEqual(await lost.ended(), ['WRAPUP', 'AGENT_HANGUP']);
});

/** the hangup Telephony reports for the phone of an offer, by default one it could not reach */
const phoneGone = (
  event: ManagedVoiceEvent,
  offer: ManagedVoiceDirectCommand,
  unreached: string | undefined = 'USER_NOT_REGISTERED',
): ManagedVoiceEvent => ({
  ...event,
  type: 'call.hangup',
  agentId: offer.agentId,
  offerId: offer.offerId!,
  blegUuid: offer.blegUuid,
  ...(unreached ? { unreached } : {}),
});

test('#1316 a phone that was not reached passes the call to the next Agent at once; a declined one waits as before', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId } = context;
  const offers = () => commands.filter((command) => command.type === 'offer.create');
  const created = await handleAndFlush(runtime, event);
  const first = offers()[0]!;
  await handleAndFlush(runtime, phoneGone(event, first));
  assert.equal(offers().length, 2);
  const second = offers()[1]!;
  assert.notEqual(second.agentId, first.agentId);
  assert.equal(commands.filter((command) => command.type === 'offer.cancel').length, 1);
  const latest = await owner.agentStateLog.findFirstOrThrow({
    where: { tenantId, userId: first.agentId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.equal(latest.state, 'AVAILABLE');
  const told = await owner.interactionEvent.findFirstOrThrow({
    where: { tenantId, type: 'interaction.offer_unreached' },
  });
  assert.deepEqual(told.payload, {
    offerId: first.offerId,
    agentId: first.agentId,
    cause: 'USER_NOT_REGISTERED',
  });
  // the same report again changes nothing, and the second Agent declines: that still lasts until the time of the offer
  await handleAndFlush(runtime, phoneGone(event, first));
  await handleAndFlush(runtime, phoneGone(event, second, ''));
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(offers().length, 2);
  const work = await owner.interaction.findUniqueOrThrow({ where: { id: created!.interactionId } });
  assert.deepEqual([work.state, work.agentId], ['ASSIGNED', second.agentId]);
});

test('#1316 the only Agent is asked again for the same call after a rest, three times a minute at most', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId } = context;
  const offers = () => commands.filter((command) => command.type === 'offer.create');
  const later = (seconds: number) =>
    owner.$executeRaw`UPDATE voice_managed_offers SET assigned_at=assigned_at-${seconds}::int*interval '1 second',
      expires_at=expires_at-${seconds}::int*interval '1 second' WHERE tenant_id=${tenantId}::uuid`;
  const tick = () => tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  await handleAndFlush(runtime, event);
  for (const asked of [1, 2]) {
    await handleAndFlush(runtime, phoneGone(event, offers().at(-1)!));
    await tick();
    assert.equal(offers().length, asked, 'the phone rests');
    await later(6);
    await tick();
    assert.equal(offers().length, asked + 1);
  }
  await handleAndFlush(runtime, phoneGone(event, offers().at(-1)!));
  await later(6);
  await tick();
  assert.equal(offers().length, 3, 'three in a minute');
  await later(50);
  await tick();
  assert.equal(offers().length, 4);
});

test('#1316 a report that comes again, or after the offer or the call is over, does not end or move the call', async (testContext) => {
  const state = async (context: Awaited<ReturnType<typeof fixture>>) => {
    const [row] = await context.owner.$queryRaw<{ state: string; outcome: string }[]>`
      SELECT i.state::text AS state,o.outcome FROM interactions i JOIN voice_managed_offers o ON o.tenant_id=i.tenant_id AND o.interaction_id=i.id
      WHERE i.tenant_id=${context.tenantId}::uuid`;
    return [row!.state, row!.outcome];
  };
  for (const [before, expected] of [
    // the only Agent: the call is in the queue without another offer
    ['again', ['QUEUED', 'UNREACHED']],
    ['expired', ['QUEUED', 'TIMED_OUT']],
    ['caller left', ['ABANDONED', 'CANCELLED']],
  ] as const) {
    const context = await fixture(0, 1);
    testContext.after(context.close);
    const { runtime, event, commands, owner, tenantId } = context;
    await handleAndFlush(runtime, event);
    const offer = commands.find((command) => command.type === 'offer.create')!;
    if (before === 'again') await handleAndFlush(runtime, phoneGone(event, offer));
    if (before === 'expired') {
      await owner.$executeRaw`UPDATE voice_managed_offers SET assigned_at=assigned_at-interval '30 seconds',expires_at=clock_timestamp() WHERE tenant_id=${tenantId}::uuid`;
      await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
    }
    if (before === 'caller left')
      await handleAndFlush(runtime, { ...event, type: 'call.hangup', agentId: undefined });
    assert.deepEqual(await state(context), expected, before);
    await handleAndFlush(runtime, phoneGone(event, offer));
    // and the real hangup of the leg, if there was one
    await handleAndFlush(runtime, phoneGone(event, offer, ''));
    assert.deepEqual(await state(context), expected, `${before}, reported late`);
  }
});

test('#1316 an Agent whose D-Phone is not registered is offered no call until it is', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId } = context;
  const { id: userId } = await owner.user.findFirstOrThrow({ where: { tenantId } });
  const [deviceId, leaseId] = [randomUUID(), randomUUID()];
  const now = new Date();
  await owner.agentVoiceDevice.create({
    data: {
      tenantId,
      id: deviceId,
      userId,
      kind: 'desktop',
      label: 'D-Phone',
      appVersion: '1.0.0',
      lastSeenAt: now,
    },
  });
  await owner.agentWorkSessionLease.create({
    data: {
      id: leaseId,
      tenantId,
      userId,
      surface: 'workspace',
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      voiceDeviceId: deviceId,
    },
  });
  const report = (sip: string) =>
    owner.agentVoiceDevice.update({
      where: { tenantId_id: { tenantId, id: deviceId } },
      data: { status: { sip, microphone: 'READY', call: 'IDLE', muted: false } },
    });
  const offers = () => commands.filter((command) => command.type === 'offer.create').length;
  // it has not told anything yet
  assert.equal((await handleAndFlush(runtime, event))?.status, 'QUEUED');
  for (const sip of ['REGISTERING', 'FAILED', 'UNREGISTERED']) {
    await report(sip);
    await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
    assert.equal(offers(), 0, sip);
  }
  await report('REGISTERED');
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(offers(), 1);
  // a session that is over says nothing about the Agent any more
  await report('UNREGISTERED');
  await owner.agentWorkSessionLease.update({
    where: { id: leaseId },
    data: { releasedAt: now, releaseReason: 'released' },
  });
  await handleAndFlush(
    runtime,
    phoneGone(
      event,
      commands.find((command) => command.type === 'offer.create')!,
    ),
  );
  await owner.$executeRaw`UPDATE voice_managed_offers SET assigned_at=assigned_at-interval '6 seconds',expires_at=expires_at-interval '6 seconds' WHERE tenant_id=${tenantId}::uuid`;
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(offers(), 2);
});

test('calls that wait for their hangup event do not keep back the commands of another call', async (testContext) => {
  // a round works on four calls at a time: as many wait, all of them ahead of the other call
  const context = await fixture(0, 5, 60_000);
  testContext.after(context.close);
  const { runtime, event, commands, port, tenantId } = context;
  const sent = (callUuid: string, type: ManagedVoiceDirectCommand['type']) =>
    commands.filter((command) => command.callUuid === callUuid && command.type === type);
  const answer = (callUuid: string): ManagedVoiceEvent => {
    const [offer] = sent(callUuid, 'offer.create');
    return {
      ...event,
      callUuid,
      type: 'call.answered',
      agentId: offer!.agentId,
      offerId: offer!.offerId!,
      blegUuid: offer!.blegUuid,
    };
  };
  const waiting: string[] = Array.from({ length: 4 }, () => randomUUID());
  for (const callUuid of waiting) {
    await handleAndFlush(runtime, { ...event, callUuid });
    // not flushed: `call.bridge` is still to be sent when the customer's leg is gone
    assert.equal((await runtime.handle(answer(callUuid)))?.status, 'ACTIVE');
    port.readback = async (command) => ({
      callerExists: !waiting.includes(command.callUuid),
      blegExists: true,
    });
  }
  const other = randomUUID();
  await handleAndFlush(runtime, { ...event, callUuid: other });
  assert.equal(sent(other, 'offer.create').length, 1);
  await handleAndFlush(runtime, answer(other));
  assert.equal(sent(other, 'call.bridge').length, 1);
  for (const callUuid of waiting) assert.equal(sent(callUuid, 'call.bridge').length, 0);

  // only their own event ends the wait
  await handleAndFlush(runtime, {
    ...event,
    callUuid: waiting[0]!,
    type: 'call.hangup',
    hangupInitiator: 'caller',
  });
  assert.equal(sent(waiting[0]!, 'call.hangup').length, 1);
  assert.equal(sent(waiting[1]!, 'call.hangup').length, 0);
  assert.equal(await context.owner.interaction.count({ where: { tenantId, state: 'ACTIVE' } }), 4);
});

test('T1b events of a transferred call reach its last segment; the one before stays as it ended', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, commands, owner, tenantId, queueId } = context;
  const answer = (offer: ManagedVoiceDirectCommand): ManagedVoiceEvent => ({
    ...event,
    type: 'call.answered',
    agentId: offer.agentId,
    offerId: offer.offerId!,
    blegUuid: offer.blegUuid,
  });
  const offers = () => commands.filter((command) => command.type === 'offer.create');
  const first = (await handleAndFlush(runtime, event))!.interactionId;
  assert.equal((await handleAndFlush(runtime, answer(offers()[0]!)))?.status, 'ACTIVE');
  // what a transfer to a queue leaves behind (T2)
  const firstAgent = offers()[0]!.agentId!;
  await owner.$executeRaw`UPDATE voice_managed_offers SET outcome='ENDED' WHERE tenant_id=${tenantId}::uuid`;
  await owner.$executeRaw`UPDATE voice_managed_calls SET terminal_reason='TRANSFERRED' WHERE tenant_id=${tenantId}::uuid`;
  await owner.interaction.update({
    where: { id: first },
    data: { state: 'WRAPUP', endedAt: new Date() },
  });
  await owner.agentStateLog.create({ data: { tenantId, userId: firstAgent, state: 'ACW' } });
  const { id: second } = await owner.interaction.create({
    data: {
      tenantId,
      queueId,
      channel: 'VOICE',
      direction: 'INBOUND',
      transferredFromInteractionId: first,
    },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_calls(tenant_id,interaction_id,telephony_node_id,call_uuid,
      first_queue_entered_at,preanswer_deadline,segment,flow_phase)
    SELECT ${tenantId}::uuid,${second}::uuid,${event.telephonyNodeId},${event.callUuid},stamp,
      stamp+interval '60 seconds',2,'TRANSFERRED' FROM (SELECT clock_timestamp() AS stamp) entered`;

  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(offers().length, 2);
  assert.notEqual(offers()[1]!.agentId, firstAgent);
  const answered = await handleAndFlush(runtime, answer(offers()[1]!));
  assert.deepEqual([answered?.interactionId, answered?.status], [second, 'ACTIVE']);
  // the hang-up button of the work that was handed on no longer reaches the customer
  for (const agentId of [firstAgent, offers()[1]!.agentId!])
    assert.equal(
      await runtime.requestAgentHangup({ tenantId, interactionId: first, agentId }),
      'NOT_ACTIVE',
    );
  const ended = await handleAndFlush(runtime, {
    ...event,
    type: 'call.hangup',
    hangupInitiator: 'caller',
  });
  assert.deepEqual([ended?.interactionId, ended?.status], [second, 'WRAPUP']);
  // an event that arrives once every segment has ended changes nothing
  await handleAndFlush(runtime, { ...event, type: 'call.hangup', hangupInitiator: 'agent' });
  const reasons = await owner.voiceManagedCall.findMany({
    where: { tenantId },
    orderBy: { segment: 'asc' },
    select: { terminalReason: true },
  });
  assert.deepEqual(
    reasons.map((row) => row.terminalReason),
    ['TRANSFERRED', 'CALLER_HANGUP'],
  );
  assert.equal(
    await owner.interactionEvent.count({ where: { tenantId, type: 'interaction.ended' } }),
    1,
  );
});

test('restart preserves capped deadline; terminal and all teardown intents survive response loss', async (testContext) => {
  const context = await fixture(59);
  testContext.after(context.close);
  const { runtime, event, owner, application, tenantId } = context;
  const created = await handleAndFlush(runtime, event);
  assert.equal(created?.status, 'ASSIGNED');
  const [offer] = await owner.$queryRaw<
    { expiresAt: Date; deadline: Date; id: string }[]
  >`SELECT o.id,o.expires_at AS "expiresAt",c.preanswer_deadline AS deadline FROM voice_managed_offers o JOIN voice_managed_calls c ON c.tenant_id=o.tenant_id AND c.interaction_id=o.interaction_id WHERE o.tenant_id=${tenantId}::uuid`;
  assert.equal(offer.expiresAt.getTime(), offer.deadline.getTime());
  await delay(1100);
  const failing = new ManagedVoiceRuntime(
    application,
    {
      execute: async () => {
        throw new Error('response lost');
      },
    },
    context.dispatchApplication,
  );
  await tickAndFlush(failing, tenantId, event.telephonyNodeId);
  const terminal = await owner.interaction.findUniqueOrThrow({
    where: { id: created!.interactionId },
  });
  assert.equal(terminal.state, 'ABANDONED');
  assert.equal(
    await owner.interactionEvent.count({
      where: { tenantId, type: 'interaction.managed_terminal' },
    }),
    1,
  );
  const pending = await owner.$queryRaw<
    { count: bigint }[]
  >`SELECT count(*) AS count FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND status='PENDING'`;
  assert.ok(pending[0].count >= 2n);
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(
    (
      await owner.$queryRaw<
        { count: bigint }[]
      >`SELECT count(*) AS count FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND status='PENDING'`
    )[0].count,
    0n,
  );
  const original = context.commands.find((command) => command.type === 'offer.create')!;
  assert.equal(
    (
      await handleAndFlush(runtime, {
        ...event,
        type: 'call.answered',
        agentId: original.agentId,
        offerId: original.offerId!,
        blegUuid: original.blegUuid,
      })
    )?.status,
    'ABANDONED',
  );
  await assert.rejects(
    withTenantDatabaseTransaction(
      application,
      tenantId,
      (transaction) =>
        transaction.$executeRaw`UPDATE voice_managed_calls SET first_queue_entered_at=first_queue_entered_at+interval '1 second',preanswer_deadline=preanswer_deadline+interval '1 second' WHERE tenant_id=${tenantId}::uuid`,
    ),
    /MANAGED_RUNTIME_IMMUTABLE/,
  );
});

test('dispatch is serialized across workers; next offer waits for actual old leg cancellation', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, owner, application, tenantId } = context;
  await handleAndFlush(runtime, event);
  const first = context.commands.find((command) => command.type === 'offer.create')!;
  await owner.$executeRaw`UPDATE voice_managed_offers SET expires_at=clock_timestamp() WHERE tenant_id=${tenantId}::uuid AND id=${first.offerId}::uuid`;
  let executing = 0,
    maxExecuting = 0,
    cancellationConfirmed = false;
  const commands: ManagedVoiceDirectCommand[] = [];
  const port: ManagedVoiceDirectPort = {
    execute: async (command) => {
      executing++;
      maxExecuting = Math.max(maxExecuting, executing);
      commands.push(command);
      await delay(50);
      executing--;
      return { confirmed: command.type === 'offer.cancel' ? cancellationConfirmed : true };
    },
  };
  const one = new ManagedVoiceRuntime(application, port, context.dispatchApplication),
    two = new ManagedVoiceRuntime(application, port, context.dispatchApplication);
  await Promise.all([
    tickAndFlush(one, tenantId, event.telephonyNodeId),
    tickAndFlush(two, tenantId, event.telephonyNodeId),
  ]);
  assert.equal(maxExecuting, 1);
  assert.equal(commands.filter((command) => command.type === 'offer.create').length, 0);
  const otherCall = { ...event, callUuid: randomUUID() };
  assert.equal((await handleAndFlush(one, otherCall))?.status, 'QUEUED');
  const reserved = await owner.agentStateLog.findFirst({
    where: { tenantId, userId: first.agentId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.equal(reserved?.state, 'RESERVED');
  cancellationConfirmed = true;
  await tickAndFlush(one, tenantId, event.telephonyNodeId);
  assert.equal(commands.filter((command) => command.type === 'offer.create').length, 1);
  assert.notEqual(
    commands.find((command) => command.type === 'offer.create')!.agentId,
    first.agentId,
  );
  await handleAndFlush(runtime, { ...event, type: 'call.hangup' });
  const late = {
    ...event,
    type: 'call.answered' as const,
    offerId: first.offerId!,
    agentId: first.agentId,
    blegUuid: first.blegUuid,
  };
  assert.equal((await handleAndFlush(runtime, late))?.status, 'ABANDONED');
});

test('teardown acknowledgement does not overwrite a newer BUSY agent state', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { runtime, event, owner, application, tenantId } = context;
  await handleAndFlush(runtime, event);
  const offer = context.commands.find((command) => command.type === 'offer.create')!;
  const blocked = new ManagedVoiceRuntime(
    application,
    {
      execute: async () => ({ confirmed: false }),
    },
    context.dispatchApplication,
  );
  await handleAndFlush(blocked, { ...event, type: 'call.hangup' });
  assert.equal(
    (
      await owner.agentStateLog.findFirst({
        where: { tenantId, userId: offer.agentId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      })
    )?.state,
    'RESERVED',
  );
  await owner.agentStateLog.create({
    data: { tenantId, userId: offer.agentId!, state: 'BUSY', reason: 'newer-state' },
  });
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal(
    (
      await owner.agentStateLog.findFirst({
        where: { tenantId, userId: offer.agentId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      })
    )?.state,
    'BUSY',
  );
});

test('managed admission rejects inactive queues, non-direct entry and unsupported media policy', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, owner, tenantId, queueId } = context;
  for (const data of [{ isActive: false }, { isActive: true, autoQmEnabled: true }]) {
    await owner.queue.update({ where: { id: queueId }, data });
    assert.equal(await handleAndFlush(runtime, { ...event, callUuid: randomUUID() }), null);
  }
  await owner.queue.update({
    where: { id: queueId },
    data: { autoQmEnabled: false },
  });
  await owner.voiceDestination.updateMany({ where: { tenantId }, data: { entryMode: 'IVR' } });
  assert.equal(await handleAndFlush(runtime, { ...event, callUuid: randomUUID() }), null);
  assert.equal(await owner.interaction.count({ where: { tenantId } }), 0);
});

test('managed admission accepts a queue with recording enabled (#991)', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, owner, tenantId, queueId } = context;
  await owner.queue.update({ where: { id: queueId }, data: { recordingEnabled: true } });
  assert.notEqual(await handleAndFlush(runtime, event), null);
  assert.equal(await owner.interaction.count({ where: { tenantId, queueId } }), 1);
});

test('old writer waiting on an interaction cannot win managed answer CAS', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, owner, application, tenantId } = context;
  const created = await handleAndFlush(runtime, event);
  const offer = context.commands.find((command) => command.type === 'offer.create')!;
  let unlock!: () => void, locked!: () => void;
  const lockAcquired = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const releaseLock = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const blocker = owner.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT id FROM interactions WHERE id=${created!.interactionId}::uuid FOR UPDATE`;
    locked();
    await releaseLock;
  });
  await lockAcquired;
  let writerStarted!: (backendPid: number) => void;
  const writerBackend = new Promise<number>((resolve) => {
    writerStarted = resolve;
  });
  const oldWriter = withTenantDatabaseTransaction(application, tenantId, async (transaction) => {
    const [backend] = await transaction.$queryRaw<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
    writerStarted(backend.pid);
    return transaction.interaction.update({
      where: { id: created!.interactionId },
      data: { state: 'ACTIVE' },
    });
  }).then(
    () => ({ rejected: false }),
    (error) => ({ rejected: /VOICE_CONFIG_V1_REQUIRED/.test(String(error)) }),
  );
  const writerPid = await writerBackend;
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const [activity] = await owner.$queryRaw<{ waiting: boolean }[]>`
        SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=${writerPid}`;
      if (activity?.waiting) {
        waiting = true;
        break;
      }
      await delay(10);
    }
    assert.equal(waiting, true, 'old writer must be waiting on the held interaction row');
  } catch (error) {
    unlock();
    await Promise.allSettled([blocker, oldWriter]);
    throw error;
  }
  const answer = handleAndFlush(runtime, {
    ...event,
    type: 'call.answered',
    agentId: offer.agentId,
    offerId: offer.offerId!,
    blegUuid: offer.blegUuid,
  });
  unlock();
  await blocker;
  const [writerResult, answerResult] = await Promise.all([oldWriter, answer]);
  assert.equal(writerResult.rejected, true);
  assert.equal(answerResult?.status, 'ACTIVE');
  assert.equal(
    await owner.interactionEvent.count({ where: { tenantId, type: 'interaction.answered' } }),
    1,
  );
  // #967: the team that took the call is recorded once, from the team of the Agent at answer time
  const [answeringAgent] = await owner.user.findMany({
    where: { tenantId, id: offer.agentId },
    select: { teamId: true },
  });
  assert.ok(answeringAgent?.teamId);
  assert.deepEqual(
    await owner.voiceInteractionHandlingAttribution.findMany({
      where: { tenantId },
      select: { interactionId: true, agentId: true, teamId: true, sourceEventId: true },
    }),
    [
      {
        interactionId: created!.interactionId,
        agentId: offer.agentId,
        teamId: answeringAgent.teamId,
        sourceEventId: `offer:${offer.offerId}`,
      },
    ],
  );
});

test('after a restart an answer nobody was told of is taken, also when the time of the offer has passed', async (testContext) => {
  for (const seconds of [0, 30, 90]) {
    const context = await fixture();
    testContext.after(context.close);
    const { runtime, event, commands, port, owner, tenantId } = context;
    const { interactionId } = (await handleAndFlush(runtime, event))!;
    const offer = commands.find((command) => command.type === 'offer.create')!;
    const recover = () => runtime.recoverRinging(tenantId, event.telephonyNodeId);
    const work = () => owner.interaction.findUniqueOrThrow({ where: { id: interactionId } });
    await withoutTriggers(owner, async (transaction) => {
      await transaction.$executeRaw`UPDATE voice_managed_offers SET assigned_at=assigned_at-${seconds}::int*interval '1 second',
        expires_at=expires_at-${seconds}::int*interval '1 second' WHERE tenant_id=${tenantId}::uuid`;
      await transaction.$executeRaw`UPDATE voice_managed_calls SET first_queue_entered_at=first_queue_entered_at-${seconds}::int*interval '1 second',
        preanswer_deadline=preanswer_deadline-${seconds}::int*interval '1 second' WHERE tenant_id=${tenantId}::uuid`;
    });
    // still ringing, or not to be read: nothing is decided
    assert.deepEqual(await recover(), []);
    port.readback = () => Promise.reject(new Error('lost'));
    assert.deepEqual(
      (await recover()).map(({ callUuid }) => callUuid),
      [event.callUuid],
    );
    assert.equal((await work()).state, 'ASSIGNED');
    port.readback = async () => ({ callerExists: true, blegExists: true, blegAnswered: true });
    // another node does not answer for this one
    assert.deepEqual(await runtime.recoverRinging(tenantId, 'fs-other'), []);
    assert.equal((await work()).state, 'ASSIGNED');
    // twice at once, and within the time of the offer together with the event itself
    await Promise.all([
      recover(),
      recover(),
      runtime.handle({
        ...event,
        type: 'call.answered',
        agentId: offer.agentId,
        offerId: offer.offerId!,
        blegUuid: offer.blegUuid,
        ...(seconds ? { recovered: true as const } : {}),
      }),
    ]);
    await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
    assert.equal((await work()).state, 'ACTIVE');
    assert.equal((await work()).agentId, offer.agentId);
    assert.deepEqual(
      commands.map(({ type, blegUuid }) => [type, blegUuid]),
      [
        ['offer.create', offer.blegUuid],
        ['call.bridge', offer.blegUuid],
      ],
    );
    assert.equal(
      await owner.interactionEvent.count({ where: { tenantId, type: 'interaction.answered' } }),
      1,
    );
  }
});

test('after a restart a customer who left while the phone rang ends the call and frees the Agent', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { runtime, event, commands, port, owner, tenantId } = context;
  const { interactionId } = (await handleAndFlush(runtime, event))!;
  // the Agent may have answered meanwhile: there is nobody to talk to
  port.readback = async () => ({ callerExists: false, blegExists: true, blegAnswered: true });
  assert.deepEqual(await runtime.recoverRinging(tenantId, event.telephonyNodeId), []);
  await runtime.flushCommands(tenantId, event.telephonyNodeId);
  const call = await owner.voiceManagedCall.findFirstOrThrow({
    where: { tenantId, interactionId },
  });
  assert.equal(call.terminalReason, 'CALLER_CANCELLED');
  assert.ok(!commands.some((command) => command.type === 'call.bridge'));
  const state = await owner.agentStateLog.findFirstOrThrow({
    where: { tenantId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  assert.equal(state.state, 'AVAILABLE');
});

test('unknown originate outcome remains durable action required without repeated reconciliation events', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { runtime, event, application, owner, tenantId } = context;
  await handleAndFlush(runtime, event);
  const failure = Object.assign(new Error('private provider details'), {
    code: 'MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN',
  });
  const restarted = new ManagedVoiceRuntime(
    application,
    {
      execute: async () => {
        throw failure;
      },
    },
    context.dispatchApplication,
  );
  await handleAndFlush(restarted, { ...event, type: 'call.hangup' });
  const count = await owner.interactionEvent.count({
    where: { tenantId, type: 'interaction.managed_reconciliation_required' },
  });
  assert.ok(count > 0);
  await tickAndFlush(restarted, tenantId, event.telephonyNodeId);
  assert.equal(
    await owner.interactionEvent.count({
      where: { tenantId, type: 'interaction.managed_reconciliation_required' },
    }),
    count,
  );
  const pending = await owner.$queryRaw<
    { status: string; lastError: string }[]
  >`SELECT status,last_error AS "lastError" FROM voice_managed_commands WHERE tenant_id=${tenantId}::uuid AND command_type IN ('offer.cancel','call.hangup')`;
  assert.ok(
    pending.every(
      (command) =>
        command.status === 'PENDING' &&
        command.lastError === 'MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN',
    ),
  );
});

test('readiness is tenant/node/version/expiry scoped and legacy writes cannot extend managed calls', async (testContext) => {
  const context = await fixture();
  testContext.after(context.close);
  const { runtime, event, application, tenantId } = context;
  await runtime.heartbeat(tenantId, 'fs-test');
  await withTenantDatabaseTransaction(application, tenantId, async (transaction) => {
    const [ready] = await transaction.$queryRaw<
      { ready: boolean; wrong: boolean }[]
    >`SELECT dc_voice_managed_runtime_ready(${tenantId}::uuid,'fs-test') AS ready,dc_voice_managed_runtime_ready(${tenantId}::uuid,'other') AS wrong`;
    assert.equal(ready.ready, true);
    assert.equal(ready.wrong, false);
    assert.equal(
      (
        await transaction.$queryRaw<
          { count: bigint }[]
        >`SELECT count(*) AS count FROM voice_managed_runtime_readiness WHERE tenant_id=${randomUUID()}::uuid`
      )[0].count,
      0n,
    );
  });
  const created = await handleAndFlush(runtime, event);
  await assert.rejects(
    withTenantDatabaseTransaction(application, tenantId, (transaction) =>
      transaction.interaction.update({
        where: { id: created!.interactionId },
        data: { offerExpiresAt: new Date(Date.now() + 120000) },
      }),
    ),
    /VOICE_CONFIG_V1_REQUIRED/,
  );
});

/** AM2.1: the values of a queue; what is left out keeps the value every queue had before. */
async function distribute(
  context: { owner: PrismaClient; tenantId: string },
  queueId: string,
  values: { offer?: number; wait?: number; rest?: number; overflow?: string },
) {
  await context.owner
    .$executeRaw`UPDATE voice_managed_queue_policies SET offer_timeout_sec=${values.offer ?? 20},
    max_total_preanswer_sec=${values.wait ?? 60},no_answer_rest_sec=${values.rest ?? 0},
    terminal_action=${values.overflow ? 'OVERFLOW_QUEUE' : 'HANGUP'},overflow_queue_id=${values.overflow ?? null}::uuid
    WHERE tenant_id=${context.tenantId}::uuid AND queue_id=${queueId}::uuid`;
}

async function waitOf(context: { owner: PrismaClient; tenantId: string }, callUuid: string) {
  const [row] = await context.owner.$queryRaw<
    { waitSec: number; offerSec: number | null; queueId: string; state: string; reason: string }[]
  >`SELECT extract(epoch FROM c.preanswer_deadline-c.first_queue_entered_at)::int AS "waitSec",
      extract(epoch FROM o.expires_at-o.assigned_at)::int AS "offerSec",i.queue_id AS "queueId",i.state,
      c.terminal_reason AS reason
    FROM voice_managed_calls c JOIN interactions i ON i.tenant_id=c.tenant_id AND i.id=c.interaction_id
    LEFT JOIN voice_managed_offers o ON o.tenant_id=c.tenant_id AND o.id=c.current_offer_id
    WHERE c.tenant_id=${context.tenantId}::uuid AND c.call_uuid=${callUuid}`;
  return row!;
}

/** Moves a waiting call into the past; only a test may, so its guard is off for the statement. */
async function age(
  context: { owner: PrismaClient; tenantId: string },
  callUuid: string,
  seconds: number,
) {
  await context.owner.$transaction(async (transaction) => {
    await transaction.$executeRaw`SET LOCAL session_replication_role=replica`;
    await transaction.$executeRaw`UPDATE voice_managed_offers o SET assigned_at=assigned_at-${seconds}*interval '1 second',expires_at=expires_at-${seconds}*interval '1 second'
      FROM voice_managed_calls c WHERE c.tenant_id=${context.tenantId}::uuid AND c.call_uuid=${callUuid}
        AND o.tenant_id=c.tenant_id AND o.interaction_id=c.interaction_id`;
    await transaction.$executeRaw`UPDATE voice_managed_calls SET first_queue_entered_at=first_queue_entered_at-${seconds}*interval '1 second',preanswer_deadline=preanswer_deadline-${seconds}*interval '1 second'
      WHERE tenant_id=${context.tenantId}::uuid AND call_uuid=${callUuid}`;
  });
}

async function addQueue(context: { owner: PrismaClient; tenantId: string; queueId: string }) {
  const { owner, tenantId, queueId } = context;
  const source = await owner.queue.findUniqueOrThrow({
    where: { id: queueId },
    include: { skills: true },
  });
  const id = randomUUID();
  await owner.queue.create({
    data: {
      id,
      tenantId,
      teamId: source.teamId,
      name: `Queue ${id}`,
      channels: ['VOICE'],
      voiceConfigVersion: 1,
      voiceWrapupPolicy: 'VOICE_NOTE_V1',
    },
  });
  await owner.queueSkill.create({
    data: { tenantId, queueId: id, skillId: source.skills[0]!.skillId, minLevel: 1 },
  });
  await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${id}::uuid)`;
  return id;
}

test('AM2.1 a queue sets its offer time and wait; a queue nobody edited keeps 20 and 60 seconds', async (testContext) => {
  for (const [values, offerSec, waitSec] of [
    [{}, 20, 60],
    [{ offer: 15, wait: 45 }, 15, 45],
    [{ offer: 60, wait: 180 }, 60, 180],
  ] as const) {
    const context = await fixture();
    testContext.after(context.close);
    await distribute(context, context.queueId, values);
    await handleAndFlush(context.runtime, context.event);
    const row = await waitOf(context, context.event.callUuid);
    assert.equal(row.offerSec, offerSec);
    assert.equal(row.waitSec, waitSec);
    // the wait of a call is stored with it: a later edit does not move a call that waits
    await distribute(context, context.queueId, {});
    await age(context, context.event.callUuid, waitSec - 1);
    await tickAndFlush(context.runtime, context.tenantId, 'fs-test');
    assert.equal((await waitOf(context, context.event.callUuid)).reason, null);
    await age(context, context.event.callUuid, 1);
    await tickAndFlush(context.runtime, context.tenantId, 'fs-test');
    const ended = await waitOf(context, context.event.callUuid);
    assert.equal(ended.state, 'ABANDONED');
    assert.equal(ended.reason, 'PREANSWER_DEADLINE_EXCEEDED');
  }
});

test('AM2.1 an Agent who missed a call rests as long as the queue says', async (testContext) => {
  for (const [rest, offeredAgain] of [
    [0, true],
    [300, false],
  ] as const) {
    const context = await fixture(0, 1);
    testContext.after(context.close);
    const { owner, tenantId, runtime, event } = context;
    await distribute(context, context.queueId, { rest });
    await handleAndFlush(runtime, event);
    await age(context, event.callUuid, 21);
    await tickAndFlush(runtime, tenantId, 'fs-test');
    const [agent] = await owner.user.findMany({ where: { tenantId, role: 'AGENT' } });
    await owner.agentStateLog.create({ data: { tenantId, userId: agent!.id, state: 'AVAILABLE' } });
    const next = { ...event, callUuid: randomUUID() };
    await handleAndFlush(runtime, next);
    assert.equal((await waitOf(context, next.callUuid)).offerSec !== null, offeredAgain);
    if (!offeredAgain) {
      await age(context, event.callUuid, 300);
      // the first tick ends the old call; its Agent is free once that line is down
      await tickAndFlush(runtime, tenantId, 'fs-test');
      await tickAndFlush(runtime, tenantId, 'fs-test');
      assert.notEqual((await waitOf(context, next.callUuid)).offerSec, null);
    }
  }
});

test('#1325 an Agent who misses as many calls in a row as the tenant allows is Not Ready and gets no next call', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, commands } = context;
  // no rest after a missed call: only the rule under test keeps calls away
  await distribute(context, context.queueId, { rest: 0 });
  const [agent] = await owner.user.findMany({ where: { tenantId, role: 'AGENT' } });
  const state = async () => {
    const latest = await owner.agentStateLog.findFirstOrThrow({
      where: { tenantId, userId: agent!.id },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    });
    return latest.reason === 'missed_offers' ? `${latest.state}:missed_offers` : latest.state;
  };
  const offers = () => commands.filter((command) => command.type === 'offer.create');
  /** a new call rings out at the Agent, and the customer leaves before it is offered again */
  const miss = async () => {
    const call = { ...event, callUuid: randomUUID() };
    const before = offers().length;
    await handleAndFlush(runtime, call);
    assert.equal(offers().length, before + 1);
    await age(context, call.callUuid, 21);
    await tickAndFlush(runtime, tenantId, 'fs-test');
    await handleAndFlush(runtime, { ...call, type: 'call.hangup', hangupInitiator: 'caller' });
  };
  /** the Agent chooses Ready ten minutes ago, after everything so far: calls made to ring out start 21 seconds ago */
  const choose = async () => {
    await owner.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET LOCAL session_replication_role=replica`;
      await transaction.$executeRaw`UPDATE voice_managed_offers SET assigned_at=assigned_at-interval '1 hour',expires_at=expires_at-interval '1 hour' WHERE tenant_id=${tenantId}::uuid AND outcome<>'PENDING'`;
      await transaction.$executeRaw`UPDATE agent_state_logs SET started_at=started_at-interval '1 hour' WHERE tenant_id=${tenantId}::uuid`;
    });
    await owner.agentStateLog.create({
      data: {
        tenantId,
        userId: agent!.id,
        state: 'AVAILABLE',
        actorUserId: agent!.id,
        startedAt: new Date(Date.now() - 600_000),
      },
    });
  };

  // nobody set a limit: nothing happens, however many are missed
  await miss();
  await miss();
  await miss();
  assert.equal(await state(), 'AVAILABLE');

  // a limit set now looks only at offers from now on
  await owner.tenantAgentPolicy.create({ data: { tenantId, missedOfferLimit: 2 } });
  await owner.$executeRaw`UPDATE tenant_agent_policies SET updated_at=now()-interval '10 seconds' WHERE tenant_id=${tenantId}::uuid`;
  await miss();
  assert.equal(await state(), 'AVAILABLE');
  await owner.$executeRaw`UPDATE tenant_agent_policies SET updated_at=now()-interval '1 hour' WHERE tenant_id=${tenantId}::uuid`;

  await choose();
  await miss();
  assert.equal(await state(), 'AVAILABLE');
  // a phone that never rang is not a missed call
  const unreached = { ...event, callUuid: randomUUID() };
  await handleAndFlush(runtime, unreached);
  await handleAndFlush(runtime, phoneGone(unreached, offers().at(-1)!));
  await handleAndFlush(runtime, { ...unreached, type: 'call.hangup', hangupInitiator: 'caller' });
  assert.equal(await state(), 'AVAILABLE');
  // nor is one the customer ended first
  const left = { ...event, callUuid: randomUUID() };
  await owner.$executeRaw`UPDATE voice_managed_offers SET assigned_at=assigned_at-interval '10 seconds' WHERE tenant_id=${tenantId}::uuid AND outcome='UNREACHED'`;
  await handleAndFlush(runtime, left);
  await handleAndFlush(runtime, { ...left, type: 'call.hangup', hangupInitiator: 'caller' });
  assert.equal(await state(), 'AVAILABLE');

  // nor one that rang for a few seconds only, because the wait of the call was over
  const short = { ...event, callUuid: randomUUID() };
  await handleAndFlush(runtime, short);
  await owner.$transaction(async (transaction) => {
    await transaction.$executeRaw`SET LOCAL session_replication_role=replica`;
    await transaction.$executeRaw`UPDATE voice_managed_offers SET assigned_at=clock_timestamp()-interval '3 seconds',expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=${tenantId}::uuid AND outcome='PENDING'`;
  });
  await tickAndFlush(runtime, tenantId, 'fs-test');
  await handleAndFlush(runtime, { ...short, type: 'call.hangup', hangupInitiator: 'caller' });
  assert.equal(await state(), 'AVAILABLE');

  await miss();
  assert.equal(await state(), 'BREAK:missed_offers');
  const next = { ...event, callUuid: randomUUID() };
  const before = offers().length;
  await handleAndFlush(runtime, next);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(offers().length, before);

  // the Agent is back: the waiting call comes, and the count starts again
  await choose();
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(offers().length, before + 1);
  await age(context, next.callUuid, 21);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.notEqual(await state(), 'BREAK:missed_offers');
});

test('AM2.1 a call whose wait ends moves once to the backup queue and waits for its limit', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId, commands } = context;
  const backup = await addQueue(context);
  // the backup queue points back: the call must not go round
  await distribute(context, queueId, { offer: 15, wait: 15, overflow: backup });
  await distribute(context, backup, { wait: 30, overflow: queueId });
  await handleAndFlush(runtime, event);
  await age(context, event.callUuid, 15);
  await owner.interaction.updateMany({
    where: { tenantId, externalId: event.callUuid },
    data: { queuedAt: new Date(Date.now() - 600_000) },
  });
  await tickAndFlush(runtime, tenantId, 'fs-test');
  const moved = await waitOf(context, event.callUuid);
  assert.equal(moved.queueId, backup);
  // the service level of the backup queue counts from the move
  const { queuedAt } = await owner.interaction.findFirstOrThrow({
    where: { tenantId, externalId: event.callUuid },
  });
  assert.ok(Math.abs(Date.now() - queuedAt.getTime()) < 60_000);
  assert.equal(moved.waitSec, 30);
  assert.equal(moved.reason, null);
  assert.equal(commands.filter((command) => command.type === 'offer.cancel').length, 1);
  assert.equal(commands.filter((command) => command.type === 'call.hangup').length, 0);
  const note = await owner.interactionEvent.findFirstOrThrow({
    where: { tenantId, type: 'interaction.overflowed' },
  });
  assert.deepEqual(note.payload, { fromQueueId: queueId, queueId: backup });
  // a restart keeps the new wait (#1043)
  const restarted = new ManagedVoiceRuntime(
    context.application,
    context.port,
    context.dispatchApplication,
  );
  await tickAndFlush(restarted, tenantId, 'fs-test');
  assert.equal((await waitOf(context, event.callUuid)).waitSec, 30);
  // both queues share a team: the Agent who missed the call in the first queue is asked again in the second
  const asked = await owner.$queryRaw<
    { agentId: string; outcome: string }[]
  >`SELECT agent_id AS "agentId",outcome FROM voice_managed_offers WHERE tenant_id=${tenantId}::uuid ORDER BY assigned_at`;
  assert.deepEqual(
    asked.map((offer) => offer.outcome),
    ['TIMED_OUT', 'PENDING'],
  );
  assert.equal(asked[0]!.agentId, asked[1]!.agentId);
  await age(context, event.callUuid, 30);
  await tickAndFlush(restarted, tenantId, 'fs-test');
  const ended = await waitOf(context, event.callUuid);
  assert.equal(ended.queueId, backup);
  assert.equal(ended.reason, 'PREANSWER_DEADLINE_EXCEEDED');
});

test('AM2.1 a backup queue that cannot take calls leaves the call to end', async (testContext) => {
  const context = await fixture(0, 0);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId } = context;
  const backup = await addQueue(context);
  await distribute(context, queueId, { overflow: backup });
  await owner.queue.update({ where: { id: backup }, data: { isActive: false } });
  await handleAndFlush(runtime, event);
  await age(context, event.callUuid, 60);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  const ended = await waitOf(context, event.callUuid);
  assert.equal(ended.queueId, queueId);
  assert.equal(ended.reason, 'PREANSWER_DEADLINE_EXCEEDED');
});

test('AM2.1 the order of Agents follows the queue', async (testContext) => {
  for (const strategy of ['LONGEST_SINCE_LAST_INTERACTION', 'ROUND_ROBIN'] as const) {
    const context = await fixture(0, 2);
    testContext.after(context.close);
    const { owner, tenantId, runtime, event, queueId, commands } = context;
    const [first, second] = await owner.user.findMany({
      where: { tenantId, role: 'AGENT' },
      orderBy: { extension: 'asc' },
    });
    // `first` has been Ready for longer and would be asked first by default, but has worked since
    await owner.queue.update({ where: { id: queueId }, data: { routingStrategy: strategy } });
    if (strategy === 'LONGEST_SINCE_LAST_INTERACTION')
      await owner.$transaction(async (transaction) => {
        // past work, written without its wrap-up result
        await transaction.$executeRaw`SET LOCAL session_replication_role=replica`;
        await transaction.interaction.create({
          data: {
            tenantId,
            queueId,
            agentId: first!.id,
            channel: 'VOICE',
            direction: 'INBOUND',
            state: 'COMPLETED',
            endedAt: new Date(),
          },
        });
      });
    else {
      const past = { ...event, callUuid: randomUUID() };
      await owner.agentStateLog.create({
        data: { tenantId, userId: second!.id, state: 'BREAK' },
      });
      await handleAndFlush(runtime, past);
      assert.equal(commands.at(-1)!.agentId, first!.id);
      await handleAndFlush(runtime, { ...past, type: 'call.hangup' });
      await owner.agentStateLog.create({
        data: { tenantId, userId: first!.id, state: 'AVAILABLE' },
      });
      await owner.agentStateLog.create({
        data: { tenantId, userId: second!.id, state: 'AVAILABLE' },
      });
    }
    commands.length = 0;
    await handleAndFlush(runtime, event);
    assert.equal(
      commands.find((command) => command.type === 'offer.create')!.agentId,
      second!.id,
      strategy,
    );
  }
});

test('AM2.1 a waiting call of a queue with higher priority is offered first', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId } = context;
  const [agent] = await owner.user.findMany({ where: { tenantId, role: 'AGENT' } });
  await owner.agentStateLog.create({ data: { tenantId, userId: agent!.id, state: 'BREAK' } });
  const urgentQueue = await addQueue(context);
  await owner.queue.update({ where: { id: urgentQueue }, data: { priority: 5 } });
  const destinationId = randomUUID();
  await owner.voiceDestination.create({
    data: { id: destinationId, tenantId, queueId: urgentQueue, destination: '2001' },
  });
  await owner.$executeRaw`UPDATE tenant_voice_provisioning_policies SET revision=revision+1,
    destination_pool=destination_pool||${JSON.stringify([{ destinationId, telephonyNodeId: 'fs-test' }])}::jsonb
    WHERE tenant_id=${tenantId}::uuid`;
  const urgent = { ...event, callUuid: randomUUID(), destination: '2001' };
  await handleAndFlush(runtime, event);
  await handleAndFlush(runtime, urgent);
  await owner.agentStateLog.create({ data: { tenantId, userId: agent!.id, state: 'AVAILABLE' } });
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal((await waitOf(context, urgent.callUuid)).state, 'ASSIGNED');
  const waiting = await waitOf(context, event.callUuid);
  assert.equal(waiting.state, 'QUEUED');
  assert.equal(waiting.queueId, queueId);
});

const OPEN_ALWAYS = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '24:00' }));

/** AM2.3: puts a queue on a schedule that is open all week, or never */
async function schedule(
  context: { owner: PrismaClient; tenantId: string },
  queueId: string,
  values: { weekly?: unknown[]; status?: 'ACTIVE' | 'DRAFT'; closedQueueId?: string } = {},
) {
  const id = randomUUID();
  await context.owner.businessHours.create({
    data: {
      id,
      tenantId: context.tenantId,
      name: id,
      timezone: 'Asia/Bangkok',
      weekly: (values.weekly ?? []) as never,
      status: values.status ?? 'ACTIVE',
    },
  });
  await context.owner
    .$executeRaw`UPDATE voice_managed_queue_policies SET business_hours_id=${id}::uuid,
    closed_action=${values.closedQueueId ? 'OVERFLOW_QUEUE' : 'HANGUP'},closed_queue_id=${values.closedQueueId ?? null}::uuid
    WHERE tenant_id=${context.tenantId}::uuid AND queue_id=${queueId}::uuid`;
  return id;
}

test('AM2.3 a call outside the hours of its queue ends without an offer', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId, commands } = context;
  await schedule(context, queueId);
  const result = await runtime.handle(event);
  assert.equal(result?.status, 'ABANDONED');
  await runtime.flushCommands(tenantId, 'fs-test');
  // the event may be delivered twice
  await handleAndFlush(runtime, event);
  const call = await waitOf(context, event.callUuid);
  assert.equal(call.state, 'ABANDONED');
  assert.equal(call.reason, 'QUEUE_CLOSED');
  assert.equal(call.offerSec, null);
  assert.deepEqual(
    commands.map((command) => command.type),
    ['call.hangup'],
  );
  const notes = await owner.interactionEvent.findMany({
    where: { tenantId, type: 'interaction.queue_closed' },
  });
  assert.deepEqual(
    notes.map((note) => note.payload),
    [{ queueId }],
  );
});

test('AM2.3 a closed queue hands its call to the queue for closed hours', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { runtime, event, queueId, commands } = context;
  const night = await addQueue(context);
  await distribute(context, night, { wait: 30, overflow: queueId });
  await schedule(context, queueId, { closedQueueId: night });
  await handleAndFlush(runtime, event);
  const call = await waitOf(context, event.callUuid);
  assert.equal(call.queueId, night);
  assert.equal(call.state, 'ASSIGNED');
  assert.equal(call.waitSec, 30);
  assert.deepEqual(
    commands.map((command) => command.type),
    ['offer.create'],
  );
});

test('AM2.3 a queue that is closed itself takes no call from another queue', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { tenantId, runtime, event, queueId } = context;
  const night = await addQueue(context);
  await schedule(context, night);
  await schedule(context, queueId, { closedQueueId: night });
  await handleAndFlush(runtime, event);
  assert.equal((await waitOf(context, event.callUuid)).reason, 'QUEUE_CLOSED');
  // nor when the wait of an open queue ends
  const open = await fixture(0, 1);
  testContext.after(open.close);
  const backup = await addQueue(open);
  await schedule(open, backup);
  await distribute(open, open.queueId, { offer: 15, wait: 15, overflow: backup });
  await handleAndFlush(open.runtime, open.event);
  await age(open, open.event.callUuid, 15);
  await tickAndFlush(open.runtime, open.tenantId, 'fs-test');
  const ended = await waitOf(open, open.event.callUuid);
  assert.equal(ended.reason, 'PREANSWER_DEADLINE_EXCEEDED');
  assert.equal(ended.queueId, open.queueId);
  assert.notEqual(tenantId, open.tenantId);
});

test('AM2.3 a call waits on when its queue closes; hours that cannot be read keep it open', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId } = context;
  const id = await schedule(context, queueId, { weekly: OPEN_ALWAYS });
  await handleAndFlush(runtime, event);
  assert.equal((await waitOf(context, event.callUuid)).state, 'ASSIGNED');
  await owner.businessHours.update({ where: { id }, data: { weekly: [] } });
  await age(context, event.callUuid, 20);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal((await waitOf(context, event.callUuid)).state, 'QUEUED');
  const draft = await fixture(0, 1);
  testContext.after(draft.close);
  await schedule(draft, draft.queueId, { status: 'DRAFT' });
  await handleAndFlush(draft.runtime, draft.event);
  assert.equal((await waitOf(draft, draft.event.callUuid)).state, 'ASSIGNED');
  const unknownZone = await fixture(0, 1);
  testContext.after(unknownZone.close);
  const broken = await schedule(unknownZone, unknownZone.queueId);
  await unknownZone.owner.businessHours.update({
    where: { id: broken },
    data: { timezone: 'Nowhere/Nothing' },
  });
  await handleAndFlush(unknownZone.runtime, unknownZone.event);
  assert.equal((await waitOf(unknownZone, unknownZone.event.callUuid)).state, 'ASSIGNED');
});

test('AM2.4 a queue that transcribes takes calls, and the end of a call asks for the transcript', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  await context.owner.queue.update({
    where: { id: context.queueId },
    data: { recordingEnabled: true, transcriptionMode: 'AUTOMATIC' },
  });
  await handleAndFlush(context.runtime, context.event);
  const offer = context.commands.find((command) => command.type === 'offer.create')!;
  const answer = {
    ...context.event,
    type: 'call.answered' as const,
    offerId: offer.offerId!,
    agentId: offer.agentId,
    blegUuid: offer.blegUuid,
  };
  await handleAndFlush(context.runtime, answer);
  await handleAndFlush(context.runtime, {
    ...context.event,
    type: 'call.hangup',
    hangupInitiator: 'caller',
  });
  const ended = await context.owner.interactionEvent.findFirstOrThrow({
    where: { tenantId: context.event.tenantId, type: 'interaction.ended' },
  });
  assert.deepEqual(ended.payload, { agentId: offer.agentId, transcription: 'AUTOMATIC' });
});

test('AM2.6 a queue accepts a lower skill level after the wait it sets, but never no skill', async (testContext) => {
  const context = await fixture(0, 1);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId } = context;
  const agent = await owner.user.findFirstOrThrow({ where: { tenantId, role: 'AGENT' } });
  const { skillId } = await owner.queueSkill.findFirstOrThrow({ where: { tenantId, queueId } });
  await owner.queueSkill.updateMany({ where: { tenantId, queueId }, data: { minLevel: 4 } });
  const level = (value: number) =>
    owner.agentSkill.updateMany({
      where: { tenantId, userId: agent.id, skillId },
      data: { level: value },
    });
  const relax = (after: number, by: number) =>
    owner.$executeRaw`UPDATE voice_managed_queue_policies SET skill_relax_after_sec=${after},skill_relax_by=${by}
      WHERE tenant_id=${tenantId}::uuid AND queue_id=${queueId}::uuid`;
  const offered = async () => (await waitOf(context, event.callUuid)).offerSec !== null;
  await level(2);
  await handleAndFlush(runtime, event);
  await age(context, event.callUuid, 25);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(await offered(), false, 'a queue that never relaxes');
  await relax(30, 2);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(await offered(), false, 'too early');
  await relax(20, 1);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(await offered(), false, 'level 3 is still needed');
  // relaxed below level 1, level 1 is still needed: an Agent without the skill gets nothing
  await relax(20, 4);
  const { level: kept } = await owner.agentSkill.findFirstOrThrow({
    where: { tenantId, userId: agent.id, skillId },
  });
  await owner.agentSkill.deleteMany({ where: { tenantId, userId: agent.id, skillId } });
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(await offered(), false, 'no skill');
  await owner.agentSkill.create({ data: { tenantId, userId: agent.id, skillId, level: kept } });
  await relax(20, 2);
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(await offered(), true);
  const assigned = await owner.interactionEvent.findFirstOrThrow({
    where: { tenantId, type: 'interaction.assigned' },
  });
  assert.equal((assigned.payload as { skillsRelaxedBy?: number }).skillsRelaxedBy, 2);
});

test('AM2.6 an Agent with every required level still comes before one who is only good enough after the wait', async (testContext) => {
  const context = await fixture(0, 2);
  testContext.after(context.close);
  const { owner, tenantId, runtime, event, queueId, commands } = context;
  const [first, second] = await owner.user.findMany({
    where: { tenantId, role: 'AGENT' },
    orderBy: { extension: 'asc' },
  });
  await handleAndFlush(runtime, event);
  // by the order of the queue alone this Agent is asked first
  const usual = commands.find((command) => command.type === 'offer.create')!.agentId;
  await handleAndFlush(runtime, { ...event, type: 'call.hangup' });
  const qualified = usual === first!.id ? second! : first!;
  await owner.queueSkill.updateMany({ where: { tenantId, queueId }, data: { minLevel: 4 } });
  await owner.agentSkill.updateMany({ where: { tenantId }, data: { level: 2 } });
  await owner.agentSkill.updateMany({
    where: { tenantId, userId: qualified.id },
    data: { level: 5 },
  });
  await owner.$executeRaw`UPDATE voice_managed_queue_policies SET skill_relax_after_sec=20,skill_relax_by=2
    WHERE tenant_id=${tenantId}::uuid AND queue_id=${queueId}::uuid`;
  const enter = async (state: 'BREAK' | 'AVAILABLE') => {
    for (const agent of [first!, second!])
      await owner.agentStateLog.create({ data: { tenantId, userId: agent.id, state } });
  };
  await enter('BREAK');
  const next = { ...event, callUuid: randomUUID() };
  await handleAndFlush(runtime, next);
  await age(context, next.callUuid, 25);
  // the one with the lower level has been Ready for longer
  await owner.agentStateLog.create({ data: { tenantId, userId: usual!, state: 'AVAILABLE' } });
  await owner.agentStateLog.create({
    data: { tenantId, userId: qualified.id, state: 'AVAILABLE' },
  });
  commands.length = 0;
  await tickAndFlush(runtime, tenantId, 'fs-test');
  assert.equal(commands.find((command) => command.type === 'offer.create')!.agentId, qualified.id);
  const assigned = await owner.interactionEvent.findFirstOrThrow({
    where: { tenantId, type: 'interaction.assigned' },
    orderBy: { createdAt: 'desc' },
  });
  // the wait did not matter for this Agent
  assert.equal('skillsRelaxedBy' in (assigned.payload as object), false);
});

/** a state the application could reach only by waiting, or through another service */
async function withoutTriggers(
  owner: PrismaClient,
  work: (transaction: Prisma.TransactionClient) => Promise<unknown>,
) {
  await owner.$transaction(async (transaction) => {
    await transaction.$executeRaw`SET LOCAL session_replication_role = replica`;
    await work(transaction);
  });
}

/** #1267: an Agent holds a call, and a second queue of another team has one Agent at work. */
async function transferFixture(customer?: 'HELD' | 'WITH_AGENT' | 'GONE') {
  const context = await fixture(0, 1);
  const { owner, tenantId, runtime, event, commands } = context;
  /** a queue of its own team with one Agent */
  const addQueue = async (name: string, extension: string) => {
    const [teamId, queueId, skillId, agentId] = [0, 0, 0, 0].map(() => randomUUID()) as [
      string,
      string,
      string,
      string,
    ];
    await owner.team.create({ data: { id: teamId, tenantId, name } });
    await owner.queue.create({
      data: {
        id: queueId,
        tenantId,
        teamId,
        name,
        channels: ['VOICE'],
        voiceConfigVersion: 1,
        voiceWrapupPolicy: 'VOICE_NOTE_V1',
      },
    });
    await owner.skill.create({
      data: { id: skillId, tenantId, teamId, code: name, name, voiceConfigVersion: 1 },
    });
    await owner.queueSkill.create({ data: { tenantId, queueId, skillId, minLevel: 1 } });
    await owner.$executeRaw`INSERT INTO voice_managed_queue_policies(tenant_id,queue_id) VALUES(${tenantId}::uuid,${queueId}::uuid)`;
    await owner.user.create({
      data: {
        id: agentId,
        tenantId,
        teamId,
        role: 'AGENT',
        displayName: name,
        email: `${agentId}@test.invalid`,
        passwordHash: 'unused',
        extension,
      },
    });
    await owner.agentSkill.create({ data: { tenantId, userId: agentId, skillId, level: 1 } });
    await owner.agentStateLog.create({ data: { tenantId, userId: agentId, state: 'AVAILABLE' } });
    return { queueId, agentId };
  };
  const { queueId: targetQueueId, agentId: targetAgentId } = await addQueue('BILLING', '2000');
  /** what FreeSWITCH answers to transfer.hold; undefined = it cannot be read */
  const line = { customer };
  context.port.execute = async (command) => {
    commands.push(command);
    if (command.type !== 'transfer.hold') return { confirmed: true };
    return line.customer ? { confirmed: true, customer: line.customer } : { confirmed: false };
  };
  const answer = (offer: ManagedVoiceDirectCommand): ManagedVoiceEvent => ({
    ...event,
    type: 'call.answered',
    agentId: offer.agentId,
    offerId: offer.offerId!,
    blegUuid: offer.blegUuid,
  });
  const interactionId = (await handleAndFlush(runtime, { ...event, caller: '0810000001' }))!
    .interactionId;
  const firstOffer = commands.find((command) => command.type === 'offer.create')!;
  assert.equal((await handleAndFlush(runtime, answer(firstOffer)))?.status, 'ACTIVE');
  const agentId = firstOffer.agentId!;
  const transferId = randomUUID();
  const ask = (values: Partial<Parameters<typeof runtime.requestQueueTransfer>[0]> = {}) =>
    runtime.requestQueueTransfer({
      tenantId,
      transferId,
      interactionId,
      agentId,
      targetQueueId,
      ...values,
    });
  return {
    ...context,
    addQueue,
    /** as if the waiting call had waited for longer than its queue allows */
    waitOver: () =>
      withoutTriggers(
        owner,
        (transaction) => transaction.$executeRaw`UPDATE voice_managed_calls
          SET first_queue_entered_at=first_queue_entered_at-interval '61 seconds',preanswer_deadline=preanswer_deadline-interval '61 seconds'
          WHERE tenant_id=${tenantId}::uuid AND terminal_reason IS NULL`,
      ),
    targetQueueId,
    targetAgentId,
    line,
    answer,
    interactionId,
    firstOffer,
    agentId,
    transferId,
    ask,
    flush: () => runtime.flushCommands(tenantId, event.telephonyNodeId),
    transfer: () =>
      owner.voiceTransfer.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: transferId } },
      }),
    work: (id: string) => owner.interaction.findUniqueOrThrow({ where: { id } }),
    segments: () =>
      owner.voiceManagedCall.findMany({ where: { tenantId }, orderBy: { segment: 'asc' } }),
    agentState: async (userId: string) =>
      (
        await owner.agentStateLog.findFirstOrThrow({
          where: { tenantId, userId },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        })
      ).state,
    sent: (type: ManagedVoiceDirectCommand['type']) =>
      commands.filter((command) => command.type === type),
  };
}

test('T2 a held customer is handed to the target queue, once, and the next Agent takes new work', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { runtime, event, owner, tenantId, interactionId, agentId, targetAgentId } = context;
  const contact = await owner.contact.create({ data: { tenantId, displayName: 'Customer' } });
  await owner.interaction.update({
    where: { id: interactionId },
    data: { contactId: contact.id },
  });
  assert.deepEqual(await context.ask({ note: ' wants a refund ' }), { status: 'REQUESTED' });
  assert.deepEqual(await context.ask(), { status: 'REQUESTED' }, 'the same request again');
  assert.deepEqual(await context.ask({ transferId: randomUUID() }), { refused: 'TRANSFER_OPEN' });
  assert.equal(
    (await context.work(interactionId)).state,
    'ACTIVE',
    'nothing moves before the hold',
  );
  await context.flush();

  const transfer = await context.transfer();
  assert.deepEqual(
    [transfer.status, transfer.note, !!transfer.customerHeldAt],
    ['COMPLETED', 'wants a refund', true],
  );
  const events = await owner.interactionEvent.findMany({ where: { tenantId } });
  assert.doesNotMatch(
    JSON.stringify([context.commands, events.map((row) => row.payload)]),
    /refund/,
    'the note stays in its own table',
  );
  const next = transfer.newInteractionId!;
  assert.equal((await context.work(interactionId)).state, 'WRAPUP');
  assert.equal(await context.agentState(agentId), 'ACW');
  const work = await context.work(next);
  assert.deepEqual(
    [work.state, work.agentId, work.queueId, work.contactId, work.externalId],
    ['ASSIGNED', targetAgentId, context.targetQueueId, contact.id, null],
  );
  assert.deepEqual(
    [work.transferredFromInteractionId, work.voiceWrapupPolicy],
    [interactionId, 'VOICE_NOTE_V1'],
  );
  assert.deepEqual(work.metadata, {
    vendor: 'freeswitch',
    telephonyNodeId: event.telephonyNodeId,
    caller: '0810000001',
    destination: '2000',
  });
  assert.deepEqual(
    (await context.segments()).map((row) => [row.segment, row.flowPhase, row.terminalReason]),
    [
      [1, null, 'TRANSFERRED'],
      [2, 'TRANSFERRED', null],
    ],
  );
  // only the first Agent's leg ends; the customer's call is never hung up
  assert.deepEqual(
    context.sent('leg.hangup').map((command) => command.blegUuid),
    [context.firstOffer.blegUuid],
  );
  assert.equal(context.sent('call.hangup').length, 0);
  assert.equal(context.sent('transfer.hold').length, 1);

  // the hang-up of that leg arrives now: it belongs to work that is over
  await handleAndFlush(runtime, {
    ...context.answer(context.firstOffer),
    type: 'call.hangup',
    hangupInitiator: 'agent',
  });
  assert.equal((await context.work(next)).state, 'ASSIGNED');
  const second = context.sent('offer.create')[1]!;
  assert.deepEqual(await handleAndFlush(runtime, context.answer(second)), {
    interactionId: next,
    status: 'ACTIVE',
    agentId: targetAgentId,
    flow: true,
  });
  await handleAndFlush(runtime, { ...event, type: 'call.hangup', hangupInitiator: 'caller' });
  assert.equal((await context.work(next)).state, 'WRAPUP');
  assert.deepEqual(await context.ask(), { status: 'COMPLETED' }, 'a late repeat moves nothing');
  assert.deepEqual(
    (await context.segments()).map((row) => row.terminalReason),
    ['TRANSFERRED', 'CALLER_HANGUP'],
  );
});

test('T2 a customer who could not be held stays with the Agent, who may ask again', async (testContext) => {
  const context = await transferFixture();
  testContext.after(context.close);
  const { interactionId, tenantId, owner } = context;
  await context.ask();
  await context.flush();
  await context.flush();
  assert.equal((await context.transfer()).status, 'REQUESTED', 'unread is not an answer');
  assert.equal(context.sent('transfer.hold').length, 2);
  context.line.customer = 'WITH_AGENT';
  await context.flush();
  const { status, reason, newInteractionId } = await context.transfer();
  assert.deepEqual([status, reason, newInteractionId], ['FAILED', 'HOLD_FAILED', null]);
  assert.equal((await context.work(interactionId)).state, 'ACTIVE');
  context.line.customer = 'HELD';
  const again = randomUUID();
  assert.deepEqual(await context.ask({ transferId: again }), { status: 'REQUESTED' });
  await context.flush();
  assert.equal(
    (
      await owner.voiceTransfer.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: again } },
      })
    ).status,
    'COMPLETED',
  );
});

test('T3 a customer nobody can place is put back with the Agent after the limit', async (testContext) => {
  for (const answer of ['unread', 'lost', 'not stored'] as const) {
    const context = await transferFixture(answer === 'not stored' ? 'HELD' : undefined);
    testContext.after(context.close);
    const { interactionId, tenantId, owner, port } = context;
    const { execute } = port;
    let bridged = false;
    port.execute = async (command) => {
      const result = await execute(command);
      if (command.type === 'call.bridge') return { confirmed: bridged };
      if (command.type === 'transfer.hold' && answer === 'lost') throw new Error('response lost');
      return result;
    };
    await context.ask();
    if (answer === 'not stored') {
      // the call cannot be handed to a queue without a policy
      await withoutTriggers(
        owner,
        (transaction) =>
          transaction.$executeRaw`DELETE FROM voice_managed_queue_policies WHERE tenant_id=${tenantId}::uuid AND queue_id=${context.targetQueueId}::uuid`,
      );
      await assert.rejects(context.flush(), /TARGET_WITHOUT_POLICY/);
    } else await context.flush();
    assert.equal((await context.transfer()).status, 'REQUESTED', 'within the limit it waits');
    assert.equal(context.sent('call.bridge').length, 1);
    await withoutTriggers(
      owner,
      (transaction) => transaction.$executeRaw`UPDATE voice_managed_commands
        SET created_at=created_at-interval '21 seconds' WHERE tenant_id=${tenantId}::uuid AND command_type='transfer.hold'`,
    );
    const asked = context.sent('transfer.hold').length;
    await context.flush();
    assert.equal(context.sent('transfer.hold').length, asked, 'too late to hold the customer');
    const { status, reason } = await context.transfer();
    assert.deepEqual([status, reason], ['FAILED', 'HOLD_FAILED']);
    const holds = () =>
      owner.voiceManagedCommand.findMany({ where: { tenantId, commandType: 'transfer.hold' } });
    assert.equal((await holds())[0]!.status, 'OBSOLETE');
    assert.equal((await context.work(interactionId)).state, 'ACTIVE');
    assert.equal((await context.segments()).length, 1);
    assert.equal(context.sent('call.bridge').length, 2, 'sent again at once');
    const again = { transferId: randomUUID() };
    assert.deepEqual(await context.ask(again), { refused: 'NOT_ACTIVE' }, 'not bridged yet');
    bridged = true;
    await context.flush();
    if (answer !== 'not stored')
      assert.deepEqual(await context.ask(again), { status: 'REQUESTED' });
  }
});

test('T2 while the hold is under way, the Agent leaving does not end the call by itself', async (testContext) => {
  const cases = [
    { customer: 'HELD', status: 'COMPLETED', leg: 2 },
    { customer: 'GONE', status: 'CUSTOMER_LEFT', leg: 1 },
  ] as const;
  for (const item of cases) {
    const context = await transferFixture();
    testContext.after(context.close);
    const { runtime, interactionId, agentId, tenantId } = context;
    await context.ask();
    // the Agent's leg is gone, the customer's is not: three ways to learn it
    context.port.readback = async () => ({ callerExists: true, blegExists: false });
    await handleAndFlush(runtime, {
      ...context.answer(context.firstOffer),
      type: 'call.hangup',
      hangupInitiator: 'agent',
    });
    assert.equal(
      await runtime.requestAgentHangup({ tenantId, interactionId, agentId }),
      'NOT_ACTIVE',
    );
    assert.equal((await context.work(interactionId)).state, 'ACTIVE');
    assert.equal((await context.transfer()).status, 'REQUESTED');
    context.line.customer = item.customer;
    await context.flush();
    assert.equal((await context.transfer()).status, item.status);
    assert.equal((await context.work(interactionId)).state, 'WRAPUP');
    assert.equal((await context.segments()).length, item.leg);
    assert.equal(context.sent('call.hangup').length, item.customer === 'GONE' ? 1 : 0);
  }
});

test('T2 the end of the customer leg ends the call and the request, whoever hung up', async (testContext) => {
  for (const [hangupInitiator, status, reason] of [
    ['caller', 'CUSTOMER_LEFT', 'CALLER_HANGUP'],
    ['agent', 'AGENT_LEFT', 'AGENT_HANGUP'],
  ] as const) {
    const context = await transferFixture();
    testContext.after(context.close);
    const { runtime, event, interactionId } = context;
    await context.ask();
    let late: (() => Promise<unknown>) | undefined = () =>
      runtime.handle({ ...event, type: 'call.hangup', hangupInitiator });
    const execute = context.port.execute;
    // FreeSWITCH held the customer, who hangs up before the Router stores that
    context.port.execute = async (command) => {
      const result = await execute(command);
      if (command.type !== 'transfer.hold') return result;
      await late?.();
      late = undefined;
      return { confirmed: true, customer: 'HELD' };
    };
    await context.flush();
    await context.flush();
    assert.equal((await context.transfer()).status, status);
    assert.equal((await context.work(interactionId)).state, 'WRAPUP');
    assert.deepEqual(
      (await context.segments()).map((row) => row.terminalReason),
      [reason],
    );
    assert.equal(context.sent('offer.create').length, 1);
    assert.equal(context.sent('call.hangup').length, 1);
    assert.equal(context.sent('transfer.hold').length, 1);
  }
});

test('T2 a target that cannot take the call, or a request by someone else, leaves the call alone', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { owner, tenantId, queueId, targetQueueId, targetAgentId, interactionId } = context;
  assert.deepEqual(await context.ask({ agentId: targetAgentId }), { refused: 'NOT_ACTIVE' });
  assert.deepEqual(await context.ask({ tenantId: randomUUID() }), { refused: 'NOT_ACTIVE' });
  assert.deepEqual(await context.ask({ targetQueueId: queueId }), { refused: 'TARGET_UNKNOWN' });
  assert.deepEqual(await context.ask({ targetQueueId: randomUUID() }), {
    refused: 'TARGET_UNKNOWN',
  });
  const notReady = { status: 'FAILED', reason: 'TARGET_NOT_READY' };
  await owner.agentStateLog.create({
    data: { tenantId, userId: targetAgentId, state: 'OFFLINE' },
  });
  assert.deepEqual(await context.ask(), notReady, 'nobody at work');
  assert.deepEqual(await context.ask({ targetQueueId: queueId }), { refused: 'ID_IN_USE' });
  await owner.agentStateLog.create({ data: { tenantId, userId: targetAgentId, state: 'BREAK' } });
  await owner.queue.update({ where: { id: targetQueueId }, data: { isActive: false } });
  assert.deepEqual(await context.ask({ transferId: randomUUID() }), notReady, 'queue switched off');
  await context.flush();
  assert.equal(context.sent('transfer.hold').length, 0);
  assert.equal((await context.work(interactionId)).state, 'ACTIVE');
  await owner.queue.update({ where: { id: targetQueueId }, data: { isActive: true } });
  assert.deepEqual(await context.ask({ transferId: randomUUID() }), { status: 'REQUESTED' });
});

test('T2 nobody takes the transferred call: back to its first queue once, then the end of the wait', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { owner, runtime, tenantId, event, queueId, targetQueueId, targetAgentId } = context;
  await owner.agentStateLog.create({ data: { tenantId, userId: targetAgentId, state: 'BREAK' } });
  await context.ask();
  await context.flush();
  const next = (await context.transfer()).newInteractionId!;
  assert.deepEqual(
    [(await context.work(next)).state, (await context.work(next)).queueId],
    ['QUEUED', targetQueueId],
  );
  await context.waitOver();
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.deepEqual(
    [(await context.work(next)).state, (await context.work(next)).queueId],
    ['QUEUED', queueId],
  );
  await context.waitOver();
  await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  assert.equal((await context.work(next)).state, 'ABANDONED');
  assert.deepEqual(
    (await context.segments()).map((row) => row.terminalReason),
    ['TRANSFERRED', 'PREANSWER_DEADLINE_EXCEEDED'],
  );
  assert.equal(context.sent('call.hangup').length, 1);
});

test('T2 a transferred call uses the backup queue of its target, and does not go back to a closed queue', async (testContext) => {
  for (const withBackup of [true, false]) {
    const context = await transferFixture('HELD');
    testContext.after(context.close);
    const { owner, runtime, tenantId, event, queueId, targetQueueId, targetAgentId } = context;
    const backup = await context.addQueue('BACKUP', '3000');
    await owner.agentStateLog.createMany({
      data: [targetAgentId, backup.agentId].map((userId) => ({ tenantId, userId, state: 'BREAK' })),
    });
    if (withBackup)
      await owner.$executeRaw`UPDATE voice_managed_queue_policies SET terminal_action='OVERFLOW_QUEUE',overflow_queue_id=${backup.queueId}::uuid
        WHERE tenant_id=${tenantId}::uuid AND queue_id=${targetQueueId}::uuid`;
    await context.ask();
    await context.flush();
    await withoutTriggers(owner, (transaction) =>
      transaction.queue.update({ where: { id: queueId }, data: { isActive: false } }),
    );
    await context.waitOver();
    await tickAndFlush(runtime, tenantId, event.telephonyNodeId);
    const work = await context.work((await context.transfer()).newInteractionId!);
    assert.deepEqual(
      [work.state, work.queueId],
      withBackup ? ['QUEUED', backup.queueId] : ['ABANDONED', targetQueueId],
    );
  }
});

test('T2 a call that came through a flow is transferred, and transferred again', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { owner, runtime, tenantId, queueId, targetAgentId } = context;
  await withoutTriggers(
    owner,
    (transaction) =>
      transaction.$executeRaw`UPDATE voice_managed_calls SET flow_phase='QUEUED' WHERE tenant_id=${tenantId}::uuid`,
  );
  await context.ask();
  await context.flush();
  const second = (await context.transfer()).newInteractionId!;
  await handleAndFlush(runtime, context.answer(context.sent('offer.create')[1]!));
  const back = randomUUID();
  // only the Agent who holds the call now can pass it on
  assert.deepEqual(await context.ask({ transferId: back, targetQueueId: queueId }), {
    refused: 'NOT_ACTIVE',
  });
  const again = { transferId: back, interactionId: second, agentId: targetAgentId };
  assert.deepEqual(await context.ask({ ...again, targetQueueId: queueId }), {
    status: 'REQUESTED',
  });
  await context.flush();
  assert.deepEqual(
    (await context.segments()).map((row) => [row.segment, row.flowPhase, row.terminalReason]),
    [
      [1, 'QUEUED', 'TRANSFERRED'],
      [2, 'TRANSFERRED', 'TRANSFERRED'],
      [3, 'TRANSFERRED', null],
    ],
  );
  assert.equal(context.sent('leg.hangup').length, 2);
});

test('T2 a call that is not bridged yet, or that the Agent dialed, is not transferred', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { owner, tenantId } = context;
  const bridge = (status: string) =>
    owner.voiceManagedCommand.updateMany({
      where: { tenantId, commandType: 'call.bridge' },
      data: { status },
    });
  await bridge('PENDING');
  assert.deepEqual(await context.ask(), { refused: 'NOT_ACTIVE' });
  await bridge('CONFIRMED');
  await withoutTriggers(
    owner,
    (transaction) =>
      transaction.$executeRaw`UPDATE voice_managed_calls SET kind='CALLBACK',destination='1001' WHERE tenant_id=${tenantId}::uuid`,
  );
  assert.deepEqual(await context.ask(), { refused: 'NOT_SUPPORTED' });
  assert.equal(await owner.voiceTransfer.count({ where: { tenantId } }), 0);
});

test('T2 a customer whose leg is gone without an event ends the request', async (testContext) => {
  const context = await transferFixture();
  testContext.after(context.close);
  await context.ask();
  context.port.readback = async () => ({ callerExists: false, blegExists: false });
  // what FreeSWITCH says to a hold of that customer; it must not be asked while the event may still come
  context.line.customer = 'GONE';
  await context.flush();
  assert.equal((await context.work(context.interactionId)).state, 'ACTIVE');
  await context.flush();
  assert.equal((await context.transfer()).status, 'CUSTOMER_LEFT');
  assert.equal((await context.work(context.interactionId)).state, 'WRAPUP');
  assert.equal(context.sent('transfer.hold').length, 0);
  assert.equal(context.sent('call.hangup').length, 1, 'the round that ends the call sends again');
});

test('T2 a customer who hangs up before the hold is sent is recorded as the one who hung up', async (testContext) => {
  const context = await transferFixture('GONE');
  testContext.after(context.close);
  await context.ask();
  context.port.readback = async () => ({ callerExists: false, blegExists: true });
  await context.flush();
  assert.equal((await context.work(context.interactionId)).state, 'ACTIVE');
  await context.runtime.handle({
    ...context.event,
    type: 'call.hangup',
    hangupInitiator: 'caller',
  });
  assert.equal((await context.transfer()).status, 'CUSTOMER_LEFT');
  assert.deepEqual(
    (await context.segments()).map((row) => row.terminalReason),
    ['CALLER_HANGUP'],
  );
  // what was kept back is settled with the next round: the hold is void and the Agent's leg ends
  await context.flush();
  assert.equal(context.sent('transfer.hold').length, 0);
  assert.equal(context.sent('call.hangup').length, 1);
  assert.deepEqual(
    await context.owner.$queryRaw`SELECT command_type AS type,status FROM voice_managed_commands
      WHERE tenant_id=${context.tenantId}::uuid AND command_type IN ('transfer.hold','call.hangup') ORDER BY command_type`,
    [
      { type: 'call.hangup', status: 'CONFIRMED' },
      { type: 'transfer.hold', status: 'OBSOLETE' },
    ],
  );
});

test('T2 the waiting sound of a transferred call starts again when it ends and after a restart', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { owner, tenantId, targetAgentId, event } = context;
  await owner.agentStateLog.create({ data: { tenantId, userId: targetAgentId, state: 'BREAK' } });
  await context.ask();
  await context.flush();
  let waits = 0;
  const runtime = new ManagedVoiceRuntime(
    context.application,
    context.port,
    context.dispatchApplication,
    {
      answer: async () => 'DONE',
      play: async () => 'PLAYING',
      wait: async () => {
        waits += 1;
        return 'PLAYING';
      },
      stop: async () => undefined,
      exists: async () => true,
      prepare: () => undefined,
    },
  );
  const line = { tenantId, telephonyNodeId: event.telephonyNodeId, callUuid: event.callUuid };
  await runtime.handleFlowEvent({
    ...line,
    type: 'playback.ended',
    token: WAITING_TOKEN,
    completed: true,
  });
  assert.equal(waits, 1);
  assert.deepEqual(await runtime.recoverFlowCalls([line]), []);
  assert.equal(waits, 2);
});

test('T2 the target queue and both Agents cannot be reconfigured while a transfer is open or its leg remains', async (testContext) => {
  const context = await transferFixture('HELD');
  testContext.after(context.close);
  const { application, tenantId, targetQueueId, agentId, owner } = context;
  const pending = (queues: string[], agents: string[]) =>
    withTenantDatabaseTransaction(application, tenantId, async (transaction) => {
      const [row] = await transaction.$queryRaw<{ pending: boolean }[]>`
        SELECT dc_voice_managed_cleanup_pending(${tenantId}::uuid,${queues}::uuid[],${agents}::uuid[]) AS pending`;
      return row!.pending;
    });
  assert.equal(await pending([targetQueueId], [agentId]), false);
  await context.ask();
  assert.equal(await pending([targetQueueId], []), true);
  assert.equal(await pending([], [agentId]), true);
  const execute = context.port.execute;
  context.port.execute = async (command) =>
    command.type === 'leg.hangup' ? { confirmed: false } : execute(command);
  await context.flush();
  assert.equal((await context.transfer()).status, 'COMPLETED');
  assert.equal(await pending([targetQueueId], []), false);
  assert.equal(await pending([], [agentId]), true, 'the leg is still there');
  // and the Agent is not rung while it is, even after the wrap-up
  await withoutTriggers(owner, (transaction) =>
    transaction.interaction.update({
      where: { id: context.interactionId },
      data: { state: 'COMPLETED' },
    }),
  );
  await owner.agentStateLog.create({ data: { tenantId, userId: agentId, state: 'AVAILABLE' } });
  const other = { ...context.event, callUuid: randomUUID() };
  assert.equal((await context.runtime.handle(other))?.status, 'QUEUED');
  context.port.execute = execute;
  await context.flush();
  assert.equal(await pending([], [agentId]), false);
  await tickAndFlush(context.runtime, tenantId, other.telephonyNodeId);
  assert.equal((await context.runtime.handle(other))?.status, 'ASSIGNED');
});

/** #1267 T5: the Agent asks a colleague before the transfer. `bridges` answers each transfer.bridge in turn. */
async function consultFixture() {
  const context = await transferFixture('HELD');
  const { owner, runtime, tenantId, port, interactionId, agentId, targetAgentId, transferId } =
    context;
  const bridge: { customer: 'HELD' | 'WITH_AGENT' | 'GONE' | undefined; back?: 'HELD' } = {
    customer: 'WITH_AGENT',
  };
  const unconfirmed = new Set<ManagedVoiceDirectCommand['type']>();
  const { execute } = port;
  port.execute = async (command) => {
    const result = await execute(command);
    if (unconfirmed.has(command.type)) return { confirmed: false };
    if (command.type !== 'transfer.bridge') return result;
    const customer = (command.back && bridge.back) || bridge.customer;
    return customer ? { confirmed: true, customer } : { confirmed: false };
  };
  const consult = (values: Partial<Parameters<typeof runtime.requestConsult>[0]> = {}) =>
    runtime.requestConsult({
      tenantId,
      transferId,
      interactionId,
      agentId,
      targetAgentId,
      ...values,
    });
  const act = (action: 'COMPLETE' | 'RETURN' | 'LEAVE') =>
    runtime.consultAction({
      tenantId,
      transferId,
      agentId: action === 'LEAVE' ? targetAgentId : agentId,
      action,
    });
  const leg = (type: ManagedVoiceEvent['type']) =>
    handleAndFlush(runtime, { ...context.answer(context.sent('consult.create')[0]!), type });
  const firstLeg = (type: ManagedVoiceEvent['type']) =>
    handleAndFlush(runtime, {
      ...context.answer(context.firstOffer),
      type,
      hangupInitiator: 'agent',
    });
  return {
    ...context,
    bridge,
    unconfirmed,
    consult,
    act,
    leg,
    firstLeg,
    result: async () => {
      const { status, reason } = await context.transfer();
      return [status, reason];
    },
    ringing: async () => {
      assert.deepEqual(await consult(), { status: 'REQUESTED' });
      await context.flush();
      assert.equal((await context.transfer()).status, 'RINGING');
    },
    talking: async () => {
      assert.deepEqual(await consult({ note: 'asks about a refund' }), { status: 'REQUESTED' });
      await context.flush();
      await leg('call.answered');
      assert.equal((await context.transfer()).status, 'TALKING');
    },
    /** later calls of the customer number arrive in another queue */
    destinationTo: (queueId: string) =>
      withoutTriggers(owner, (transaction) =>
        transaction.voiceDestination.updateMany({ where: { tenantId }, data: { queueId } }),
      ),
    /** as if this much time had passed for the request */
    later: (seconds: number) =>
      withoutTriggers(
        owner,
        (transaction) => transaction.$executeRaw`UPDATE voice_transfers
          SET customer_held_at=customer_held_at-${seconds}::int*interval '1 second',consult_expires_at=consult_expires_at-${seconds}::int*interval '1 second'
          WHERE tenant_id=${tenantId}::uuid`,
      ),
  };
}

test('T7 an Agent who was asked cannot be reconfigured until their leg is gone', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { application, tenantId, targetAgentId } = context;
  const pending = (agentId: string) =>
    withTenantDatabaseTransaction(application, tenantId, async (transaction) => {
      const [row] = await transaction.$queryRaw<{ pending: boolean }[]>`
        SELECT dc_voice_managed_cleanup_pending(${tenantId}::uuid,${[]}::uuid[],${[agentId]}::uuid[]) AS pending`;
      return row!.pending;
    });
  await context.talking();
  context.unconfirmed.add('leg.hangup');
  await context.act('RETURN');
  await context.flush();
  assert.equal((await context.transfer()).status, 'RETURNED');
  assert.equal(await pending(targetAgentId), true);
  assert.equal(await pending(randomUUID()), false);
  context.unconfirmed.clear();
  await context.flush();
  assert.equal(await pending(targetAgentId), false);
});

test('T5 the second Agent is asked first, then takes the customer as work of their own', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { runtime, owner, tenantId, interactionId, agentId, targetAgentId } = context;
  assert.deepEqual((await runtime.consultTargets({ tenantId, interactionId, agentId })) as object, {
    agents: [{ agentId: targetAgentId, name: 'BILLING', teamName: 'BILLING', state: 'FREE' }],
  });
  assert.deepEqual(await context.consult({ note: ' refund ' }), { status: 'REQUESTED' });
  assert.equal(await context.agentState(targetAgentId), 'RESERVED');
  assert.deepEqual(await context.consult(), { status: 'REQUESTED' }, 'the same request again');
  await context.flush();
  const hold = context.sent('transfer.hold')[0]!;
  assert.deepEqual([hold.consult, hold.blegUuid], [true, context.firstOffer.blegUuid]);
  const ring = context.sent('consult.create')[0]!;
  assert.deepEqual(
    [ring.agentId, ring.agentExtension, ring.offerId, ring.firstLegUuid, ring.caller],
    [targetAgentId, '2000', context.transferId, context.firstOffer.blegUuid, '1000'],
  );
  assert.equal('customerWithheld' in ring, false);
  assert.equal((await context.transfer()).status, 'RINGING');
  assert.deepEqual(await context.act('COMPLETE'), { status: 'RINGING' }, 'nobody to take it yet');
  await context.leg('call.answered');
  assert.equal(await context.agentState(targetAgentId), 'BUSY');
  assert.equal(context.sent('consult.bridge')[0]!.firstLegUuid, context.firstOffer.blegUuid);
  assert.equal((await context.work(interactionId)).state, 'ACTIVE', 'the work has not moved');

  assert.deepEqual(await context.act('COMPLETE'), { status: 'COMPLETING' });
  await context.flush();
  const transfer = await context.transfer();
  assert.equal(transfer.status, 'COMPLETED');
  const work = await context.work(transfer.newInteractionId!);
  assert.deepEqual(
    [work.state, work.agentId, work.queueId, work.transferredFromInteractionId],
    ['ACTIVE', targetAgentId, context.queueId, interactionId],
  );
  assert.ok(work.answeredAt);
  assert.equal((await context.work(interactionId)).state, 'WRAPUP');
  assert.deepEqual(
    [await context.agentState(agentId), await context.agentState(targetAgentId)],
    ['ACW', 'BUSY'],
  );
  assert.deepEqual(
    (await context.segments()).map((row) => [row.segment, row.flowPhase, row.terminalReason]),
    [
      [1, null, 'TRANSFERRED'],
      [2, 'TRANSFERRED', null],
    ],
  );
  assert.deepEqual(
    context.sent('leg.hangup').map((command) => command.blegUuid),
    [context.firstOffer.blegUuid],
  );
  assert.equal(context.sent('call.bridge').at(-1)!.takenOver, true);
  assert.equal(
    (
      await owner.voiceInteractionHandlingAttribution.findFirstOrThrow({
        where: { tenantId, interactionId: work.id },
      })
    ).agentId,
    targetAgentId,
  );
  assert.deepEqual(await context.act('RETURN'), { status: 'COMPLETED' }, 'too late to go back');

  // the leg of the first Agent ends: work that is over. The leg of the second one ends the new work
  await context.firstLeg('call.hangup');
  assert.equal((await context.work(work.id)).state, 'ACTIVE');
  await handleAndFlush(runtime, {
    ...context.answer(ring),
    type: 'call.hangup',
    hangupInitiator: 'agent',
  });
  assert.equal((await context.work(work.id)).state, 'WRAPUP');
  assert.equal(await context.agentState(targetAgentId), 'ACW');
  assert.equal(context.sent('offer.create').length, 1, 'nobody else was rung');
  assert.doesNotMatch(JSON.stringify(context.commands), /refund/);
});

test('after a restart the second Agent who answered a consult meanwhile talks to the first', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { runtime, tenantId, event, port } = context;
  await context.ringing();
  await context.later(21);
  port.readback = async (command) => ({
    callerExists: true,
    blegExists: true,
    ...(command.type === 'consult.create' ? { blegAnswered: true as const } : {}),
  });
  assert.deepEqual(await runtime.recoverRinging(tenantId, event.telephonyNodeId), []);
  assert.equal((await context.transfer()).status, 'TALKING');
  await context.flush();
  assert.equal(context.sent('consult.bridge').length, 1);
  assert.equal(await context.agentState(context.targetAgentId), 'BUSY');
});

test('T5 whoever ends the consult, the customer goes back to the first Agent and the second is free again', async (testContext) => {
  for (const [from, end, reason] of [
    ['ringing', 'RETURN', 'AGENT_CANCELLED'],
    ['ringing', 'LEAVE', 'NO_ANSWER'],
    ['ringing', 'rejected', 'NO_ANSWER'],
    ['ringing', 'late', 'NO_ANSWER'],
    ['talking', 'RETURN', 'AGENT_CANCELLED'],
    ['talking', 'LEAVE', 'CONSULT_HANGUP'],
    ['talking', 'hangup', 'CONSULT_HANGUP'],
    ['talking', 'late', 'HOLD_LIMIT'],
    ['talking', 'lost', 'CONSULT_HANGUP'],
  ] as const) {
    const context = await consultFixture();
    testContext.after(context.close);
    const { runtime, tenantId, event, interactionId, targetAgentId } = context;
    await context[from]();
    const tick = () => tickAndFlush(runtime, tenantId, event.telephonyNodeId);
    if (end === 'RETURN' || end === 'LEAVE') {
      assert.deepEqual(await context.act(end), { status: 'RETURNING', reason });
      await context.flush();
    } else if (end === 'late') {
      await tick();
      assert.equal((await context.transfer()).endedAt, null, 'not yet');
      await context.later(from === 'ringing' ? 21 : 301);
      await tick();
    } else if (end === 'lost') {
      context.port.readback = async (command) => ({
        callerExists: true,
        blegExists: command.type !== 'consult.create',
      });
      await context.flush();
      assert.equal((await context.transfer()).status, 'TALKING');
      await context.flush();
    } else await context.leg('call.hangup');
    assert.deepEqual(await context.result(), ['RETURNED', reason], `${from} ${end}`);
    const back = context.sent('transfer.bridge');
    assert.deepEqual(
      back.map((command) => [command.back, command.blegUuid]),
      [[true, context.firstOffer.blegUuid]],
    );
    assert.deepEqual(
      context.sent('leg.hangup').map((command) => command.agentId),
      [targetAgentId],
    );
    assert.equal(await context.agentState(targetAgentId), 'AVAILABLE');
    assert.equal((await context.work(interactionId)).state, 'ACTIVE');
    assert.equal((await context.segments()).length, 1);
    // the leg of the second Agent reports its end now
    await context.leg('call.hangup');
    assert.equal((await context.work(interactionId)).state, 'ACTIVE');
    assert.deepEqual(await context.ask({ transferId: randomUUID() }), { status: 'REQUESTED' });
  }
});

test('T5 the first Agent leaves: the second takes the customer, or the customer waits again', async (testContext) => {
  for (const [from, how] of [
    ['ringing', 'event'],
    ['ringing', 'button'],
    ['ringing', 'lost'],
    ['talking', 'event'],
    ['talking', 'button'],
    ['talking', 'lost'],
  ] as const) {
    const context = await consultFixture();
    testContext.after(context.close);
    const { runtime, tenantId, interactionId, agentId, targetAgentId, queueId } = context;
    await context[from]();
    if (how === 'event') await context.firstLeg('call.hangup');
    else if (how === 'button') {
      assert.equal(await runtime.requestAgentHangup({ tenantId, interactionId, agentId }), 'ENDED');
      await context.flush();
    } else {
      context.port.readback = async (command) => ({
        callerExists: true,
        blegExists: command.agentId === targetAgentId,
      });
      await context.flush();
      await context.flush();
    }
    const transfer = await context.transfer();
    const next = await context.work(transfer.newInteractionId!);
    assert.equal((await context.work(interactionId)).state, 'WRAPUP');
    assert.equal(next.queueId, queueId);
    if (from === 'talking') {
      assert.deepEqual([transfer.status, next.state], ['COMPLETED', 'ACTIVE']);
      assert.equal(next.agentId, targetAgentId);
    } else {
      assert.deepEqual([transfer.status, next.state], ['AGENT_LEFT', 'QUEUED']);
      assert.equal(await context.agentState(targetAgentId), 'AVAILABLE');
    }
    assert.equal(context.sent('call.hangup').length, 0);
  }
});

test('T5 a join that does not come about: back to the first Agent, else the customer waits again', async (testContext) => {
  for (const withFirst of [true, false]) {
    const context = await consultFixture();
    testContext.after(context.close);
    const { interactionId, targetAgentId, owner } = context;
    await context.talking();
    context.bridge.customer = 'HELD';
    if (withFirst)
      // the second Agent is gone, the first is not
      context.port.execute = ((execute) => async (command) =>
        command.type === 'transfer.bridge' && command.back
          ? (context.commands.push(command), { confirmed: true, customer: 'WITH_AGENT' })
          : execute(command))(context.port.execute);
    await context.act('COMPLETE');
    await context.flush();
    await context.flush();
    const transfer = await context.transfer();
    assert.equal(transfer.reason, 'BRIDGE_FAILED');
    assert.equal(transfer.status, withFirst ? 'RETURNED' : 'AGENT_LEFT');
    assert.equal((await context.work(interactionId)).state, withFirst ? 'ACTIVE' : 'WRAPUP');
    if (!withFirst) assert.equal((await context.work(transfer.newInteractionId!)).state, 'QUEUED');
    assert.equal(await context.agentState(targetAgentId), 'AVAILABLE');
    assert.equal(await owner.voiceManagedOffer.count({ where: { id: transfer.id } }), 0);
  }
});

test('T5 a join nobody can read back is given up after the limit', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { owner, tenantId } = context;
  await context.talking();
  context.bridge.customer = undefined;
  await context.act('COMPLETE');
  await context.flush();
  assert.equal((await context.transfer()).status, 'COMPLETING');
  const old = () =>
    withoutTriggers(
      owner,
      (transaction) => transaction.$executeRaw`UPDATE voice_managed_commands
        SET created_at=created_at-interval '21 seconds' WHERE tenant_id=${tenantId}::uuid AND command_type='transfer.bridge'`,
    );
  await old();
  await context.flush();
  assert.deepEqual(await context.result(), ['RETURNING', 'BRIDGE_FAILED']);
  // the customer may be on the Agent's leg by now: the button must not take that leg
  assert.equal(
    await context.runtime.requestAgentHangup({
      tenantId,
      interactionId: context.interactionId,
      agentId: context.agentId,
    }),
    'NOT_ACTIVE',
  );
  assert.deepEqual(await context.result(), ['RETURNING', 'BRIDGE_FAILED']);
  await old();
  await context.flush();
  assert.deepEqual(await context.result(), ['AGENT_LEFT', 'BRIDGE_FAILED']);
  assert.equal((await context.work((await context.transfer()).newInteractionId!)).state, 'QUEUED');
});

test('T5 the customer hangs up at any step: no new work, and both Agents are let go', async (testContext) => {
  for (const step of ['requested', 'ringing', 'talking', 'completing', 'returning'] as const) {
    const context = await consultFixture();
    testContext.after(context.close);
    const { runtime, event, interactionId, agentId, targetAgentId } = context;
    if (step === 'requested') {
      context.line.customer = undefined;
      await context.consult({ note: 'refund' });
    } else if (step === 'ringing') await context.ringing();
    else await context.talking();
    context.bridge.customer = undefined;
    if (step === 'completing') await context.act('COMPLETE');
    if (step === 'returning') await context.act('RETURN');
    // FreeSWITCH names the side that ended a leg without a partner either way
    const hangupInitiator = step === 'requested' ? 'caller' : 'agent';
    await handleAndFlush(runtime, { ...event, type: 'call.hangup', hangupInitiator });
    const transfer = await context.transfer();
    assert.deepEqual([transfer.status, transfer.newInteractionId], ['CUSTOMER_LEFT', null], step);
    assert.equal(transfer.note, null, 'nobody gets the work, so nobody gets the note');
    assert.equal((await context.work(interactionId)).state, 'WRAPUP');
    assert.deepEqual(
      (await context.segments()).map((row) => row.terminalReason),
      ['CALLER_HANGUP'],
    );
    assert.deepEqual(
      [await context.agentState(agentId), await context.agentState(targetAgentId)],
      ['ACW', 'AVAILABLE'],
    );
    assert.equal(context.sent('leg.hangup').length, step === 'requested' ? 0 : 1);
  }
});

test('T5 the hold fails: the Agent keeps the customer and the second is free', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  context.line.customer = 'WITH_AGENT';
  await context.consult();
  await context.flush();
  assert.deepEqual(await context.result(), ['FAILED', 'HOLD_FAILED']);
  assert.equal(await context.agentState(context.targetAgentId), 'AVAILABLE');
  assert.equal(context.sent('consult.create').length, 0);
});

test('T5 the phone of the second Agent is told when the customer withheld the number', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { owner, interactionId } = context;
  const { metadata } = await owner.interaction.findUniqueOrThrow({ where: { id: interactionId } });
  await owner.interaction.update({
    where: { id: interactionId },
    data: { metadata: { ...(metadata as object), caller: 'anonymous' } },
  });
  await context.consult();
  await context.flush();
  const ring = context.sent('consult.create')[0]!;
  assert.deepEqual([ring.caller, ring.customerWithheld], ['1000', true]);
});

test('T5 an Agent who is asked takes no other call, whatever a Supervisor sets, until that leg is gone', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { owner, runtime, tenantId, event, targetAgentId, targetQueueId } = context;
  await context.destinationTo(targetQueueId);
  const available = () =>
    owner.agentStateLog.create({ data: { tenantId, userId: targetAgentId, state: 'AVAILABLE' } });
  await context.ringing();
  await available();
  const other = { ...event, callUuid: randomUUID() };
  assert.equal((await handleAndFlush(runtime, other))?.status, 'QUEUED');
  const tick = () => tickAndFlush(runtime, tenantId, event.telephonyNodeId);
  await tick();
  context.unconfirmed.add('leg.hangup');
  await context.act('RETURN');
  await context.flush();
  assert.equal((await context.transfer()).status, 'RETURNED');
  await tick();
  assert.equal((await runtime.handle(other))?.status, 'QUEUED', 'the leg is still there');
  context.unconfirmed.clear();
  await context.flush();
  await tick();
  assert.equal((await runtime.handle(other))?.status, 'ASSIGNED');
});

test('T5 only a free Agent can be asked, by the Agent who holds the call', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { owner, runtime, tenantId, interactionId, agentId, targetAgentId } = context;
  const refuse = async (values: Parameters<typeof context.consult>[0], refused: string) =>
    assert.deepEqual(await context.consult(values), { refused });
  await refuse({ agentId: targetAgentId }, 'NOT_ACTIVE');
  await refuse({ tenantId: randomUUID() }, 'NOT_ACTIVE');
  await refuse({ targetAgentId: agentId }, 'TARGET_UNKNOWN');
  await refuse({ targetAgentId: randomUUID() }, 'TARGET_UNKNOWN');
  const list = async (search?: string) => {
    const answer = await runtime.consultTargets({
      tenantId,
      interactionId,
      agentId,
      ...(search ? { search } : {}),
    });
    return 'agents' in answer ? answer.agents.map((agent) => agent.state) : answer;
  };
  assert.deepEqual(await list('bill'), ['FREE']);
  assert.deepEqual(await list('%'), []);
  for (const [state, shown] of [
    ['BREAK', 'AWAY'],
    ['OFFLINE', 'OFFLINE'],
    ['BUSY', 'BUSY'],
  ] as const) {
    await owner.agentStateLog.create({ data: { tenantId, userId: targetAgentId, state } });
    assert.deepEqual(await list(), [shown]);
    assert.deepEqual(await context.consult({ transferId: randomUUID() }), {
      status: 'FAILED',
      reason: 'TARGET_NOT_READY',
    });
  }
  await context.flush();
  assert.equal(context.sent('transfer.hold').length, 0);
  await owner.agentStateLog.create({
    data: { tenantId, userId: targetAgentId, state: 'AVAILABLE' },
  });
  await context.talking();
  assert.deepEqual(await context.ask({ transferId: randomUUID() }), { refused: 'TRANSFER_OPEN' });
  // each Agent has their own part
  const act = (who: string, action: 'COMPLETE' | 'RETURN' | 'LEAVE') =>
    runtime.consultAction({ tenantId, transferId: context.transferId, agentId: who, action });
  assert.deepEqual(await act(targetAgentId, 'COMPLETE'), { refused: 'TARGET_UNKNOWN' });
  assert.deepEqual(await act(targetAgentId, 'RETURN'), { refused: 'TARGET_UNKNOWN' });
  assert.deepEqual(await act(agentId, 'LEAVE'), { refused: 'TARGET_UNKNOWN' });
  assert.equal((await context.transfer()).status, 'TALKING');
});

test('T5 two Agents ask the same colleague at once: one of them is told that the colleague is busy', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { owner, runtime, tenantId, event, targetAgentId } = context;
  const other = await context.addQueue('OTHER', '5000');
  await context.destinationTo(other.queueId);
  const call = { ...event, callUuid: randomUUID() };
  const second = (await handleAndFlush(runtime, call))!.interactionId;
  const offer = context.sent('offer.create').find((command) => command.agentId === other.agentId)!;
  await handleAndFlush(runtime, { ...context.answer(offer), callUuid: call.callUuid });
  const answers = await Promise.all([
    context.consult(),
    context.consult({
      transferId: randomUUID(),
      interactionId: second,
      agentId: other.agentId,
      targetAgentId,
    }),
  ]);
  assert.deepEqual(answers.map((answer) => ('status' in answer ? answer.status : answer)).sort(), [
    'FAILED',
    'REQUESTED',
  ]);
});

test('T6 the queue of the call says where its Agents may send it', async (testContext) => {
  const context = await consultFixture();
  testContext.after(context.close);
  const { runtime, owner, tenantId, interactionId, agentId, targetAgentId, queueId } = context;
  const asked = { tenantId, interactionId, agentId };
  const { teamId } = await owner.user.findUniqueOrThrow({ where: { id: targetAgentId } });
  const { id: billing } = await owner.queue.findFirstOrThrow({ where: { tenantId, teamId } });
  const other = await owner.queue.findFirstOrThrow({ where: { tenantId, id: queueId } });
  const set = (data: Prisma.VoiceManagedQueuePolicyUpdateInput) =>
    withoutTriggers(owner, (transaction) =>
      transaction.voiceManagedQueuePolicy.update({
        where: { tenantId_queueId: { tenantId, queueId } },
        data,
      }),
    );
  const lists = async () => {
    const queues = await runtime.transferTargets(asked);
    const agents = await runtime.consultTargets(asked);
    assert.ok('queues' in queues && 'agents' in agents);
    return [
      queues.queues.map((queue) => queue.queueId),
      agents.agents.map((agent) => agent.agentId),
    ];
  };
  assert.deepEqual(await lists(), [[billing], [targetAgentId]]);
  await set({ transferQueues: 'LISTED', transferQueueIds: [billing] });
  await set({ transferAgents: 'LISTED', transferTeamIds: [teamId!] });
  assert.deepEqual(await lists(), [[billing], [targetAgentId]]);
  // a list of others, and an Agent without a team is in none
  await set({ transferQueueIds: [randomUUID()], transferTeamIds: [other.teamId ?? randomUUID()] });
  assert.deepEqual(await lists(), [[], []]);
  // asking for one that is not in the list is refused as well
  const ask = () =>
    runtime.requestQueueTransfer({ ...asked, transferId: randomUUID(), targetQueueId: billing });
  assert.deepEqual(await context.consult(), { refused: 'TARGET_UNKNOWN' });
  assert.deepEqual(await ask(), { refused: 'TARGET_UNKNOWN' });
  await set({ transferTeamIds: [teamId!] });
  await withoutTriggers(owner, (transaction) =>
    transaction.user.update({ where: { id: targetAgentId }, data: { teamId: null } }),
  );
  assert.deepEqual(await lists(), [[], []]);
  await set({ transferQueues: 'NONE', transferQueueIds: [] });
  await set({ transferAgents: 'NONE', transferTeamIds: [] });
  assert.deepEqual(await lists(), [[], []]);
  // asking anyway is refused before anything happens to the customer
  assert.deepEqual(await context.consult(), { refused: 'TARGET_UNKNOWN' });
  assert.deepEqual(await ask(), { refused: 'TARGET_UNKNOWN' });
  assert.equal(await owner.voiceTransfer.count({ where: { tenantId } }), 0);
  await set({ transferQueues: 'LISTED', transferQueueIds: [billing] });
  assert.ok('status' in (await ask()));
});
