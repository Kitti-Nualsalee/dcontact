/**
 * #1112 Phone step 2: history, one call and hang up through the application role (RLS on), with rows written as the
 * API and Telephony write them
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { PhoneController } from './phone-api.js';

const applicationUrl =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';

async function fixture(t: TestContext) {
  const owner = new PrismaClient();
  const application = new PrismaClient({ datasources: { db: { url: applicationUrl } } });
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  const me = randomUUID();
  const colleague = randomUUID();
  const stranger = randomUUID();
  t.after(async () => {
    for (const id of [tenantId, otherTenant]) {
      await owner.$executeRaw`DELETE FROM phone_calls WHERE tenant_id = ${id}::uuid`;
      await owner.cgDecisionLog.deleteMany({ where: { tenantId: id } });
      await owner.agentStateLog.deleteMany({ where: { tenantId: id } });
      await owner.user.deleteMany({ where: { tenantId: id } });
      await owner.tenantPlanBinding.deleteMany({ where: { tenantId: id } });
      await owner.tenant.deleteMany({ where: { id } });
    }
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  const [role] = await application.$queryRaw<{ bypass: boolean }[]>`
    SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`;
  assert.equal(role?.bypass, false);
  for (const id of [tenantId, otherTenant]) {
    await owner.tenant.create({
      data: { id, name: id, slug: `phone-${id}`, sipDomain: `${id.slice(0, 8)}.phone.test` },
    });
    await owner.tenantPlanBinding.create({
      data: {
        tenantId: id,
        planCode: 'starter',
        planVersion: 1,
        snapshotDigest: 'a'.repeat(64),
        entitlements: { module_phone: true },
        provisioningRequestId: randomUUID(),
      },
    });
  }
  await owner.user.createMany({
    data: [
      [me, tenantId],
      [colleague, tenantId],
      [stranger, otherTenant],
    ].map(([id, tenant], index) => ({
      id: id!,
      tenantId: tenant!,
      email: `${id}@test.invalid`,
      displayName: 'Employee',
      passwordHash: 'unused',
      role: 'AGENT' as const,
      extension: String(1001 + index),
    })),
  });
  const controller = new PhoneController(application, {
    authorize: async () => {
      throw new Error('not used');
    },
  });
  /** a call row as the API and Telephony leave it */
  async function call(
    user: string,
    tenant: string,
    values: { status: string; createdAt?: Date; [column: string]: unknown },
  ) {
    const id = randomUUID();
    const decisionId = randomUUID();
    await owner.cgDecisionLog.create({
      data: {
        id: decisionId,
        tenantId: tenant,
        channel: 'VOICE',
        purpose: 'PHONE_DIRECT',
        source: 'PHONE',
        sourceId: id,
        actionKey: `phone:${user}:${id}`,
        inputHash: 'f'.repeat(64),
        decision: 'ALLOW',
        reasonCode: 'PHONE_ALLOWED',
        policyVersion: 1,
        gate: 'HARD_RESTRICTION',
        trace: [],
      },
    });
    const { status, createdAt, ...rest } = values;
    await owner.phoneCall.create({
      data: {
        tenantId: tenant,
        id,
        userId: user,
        clientRequestId: `req-${id.slice(0, 12)}`,
        decisionId,
        destination: '+66812345678',
        extension: '1001',
        deviceLegUuid: randomUUID(),
        remoteLegUuid: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        status,
        ...(status === 'PENDING' ? {} : { dispatchedAt: new Date() }),
        ...(createdAt ? { createdAt } : {}),
        ...rest,
      },
    });
    return id;
  }
  const as = (userId: string, tenant = tenantId) =>
    ({ gatewayIdentity: { tenantId: tenant, userId } }) as unknown as AuthenticatedGatewayRequest;
  const row = (id: string, tenant = tenantId) =>
    owner.phoneCall.findUniqueOrThrow({ where: { tenantId_id: { tenantId: tenant, id } } });
  return {
    owner,
    application,
    tenantId,
    otherTenant,
    me,
    colleague,
    stranger,
    controller,
    call,
    as,
    row,
  };
}

test('history lists only my calls of the last 180 days, newest first, in pages', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  const minutes = (n: number) => new Date(now - n * 60_000);
  const ended = await f.call(f.me, f.tenantId, {
    status: 'ENDED',
    createdAt: minutes(30),
    answeredAt: minutes(29),
    endedAt: new Date(minutes(29).getTime() + 95_000),
    endedBy: 'REMOTE',
    hangupCause: 'NORMAL_CLEARING',
  });
  const busy = await f.call(f.me, f.tenantId, {
    status: 'ENDED',
    createdAt: minutes(20),
    endedAt: minutes(20),
    endedBy: 'REMOTE',
    hangupCause: 'USER_BUSY',
  });
  const live = await f.call(f.me, f.tenantId, {
    status: 'ANSWERED',
    createdAt: minutes(1),
    deviceAnsweredAt: minutes(1),
    answeredAt: minutes(1),
  });
  await f.call(f.me, f.tenantId, {
    status: 'FAILED',
    failureReason: 'NO_RESULT',
    createdAt: minutes(181 * 24 * 60),
  });
  await f.call(f.colleague, f.tenantId, { status: 'PENDING' });
  await f.call(f.stranger, f.otherTenant, { status: 'PENDING' });

  const first = await f.controller.history(f.as(f.me), undefined, '2');
  assert.deepEqual(
    first.calls.map((call) => [call.callId, call.state]),
    [
      [live, 'active'],
      [busy, 'busy'],
    ],
  );
  assert.ok(first.next);
  const second = await f.controller.history(f.as(f.me), first.next!, '2');
  assert.deepEqual(
    second.calls.map((call) => [call.callId, call.state, call.durationSeconds]),
    [[ended, 'completed', 95]],
  );
  assert.equal(second.next, null);
  await assert.rejects(f.controller.history(f.as(f.me), 'nope', undefined), { status: 400 });
  await assert.rejects(f.controller.history(f.as(f.me), undefined, '51'), { status: 400 });
});

test("another user's or another tenant's call is not found, and cannot be hung up", async (t) => {
  const f = await fixture(t);
  const mine = await f.call(f.me, f.tenantId, { status: 'DIALING' });
  assert.equal((await f.controller.one(f.as(f.me), mine)).state, 'device_ringing');
  await assert.rejects(f.controller.one(f.as(f.colleague), mine), { status: 404 });
  await assert.rejects(f.controller.hangup(f.as(f.colleague), mine), { status: 404 });
  await assert.rejects(f.controller.one(f.as(f.stranger, f.otherTenant), mine), { status: 404 });
  await assert.rejects(f.controller.one(f.as(f.me), 'not-a-uuid'), { status: 404 });
  assert.equal((await f.row(mine)).hangupRequestedAt, null);
});

test('hang up cancels a call not yet dialled and asks Telephony to end a dialled one', async (t) => {
  const f = await fixture(t);
  const pending = await f.call(f.me, f.tenantId, { status: 'PENDING' });
  assert.equal((await f.controller.hangup(f.as(f.me), pending)).state, 'cancelled');
  const cancelled = await f.row(pending);
  assert.deepEqual([cancelled.status, cancelled.failureReason], ['FAILED', 'CANCELLED']);

  const dialled = await f.call(f.me, f.tenantId, {
    status: 'ANSWERED',
    deviceAnsweredAt: new Date(),
    answeredAt: new Date(),
  });
  assert.equal((await f.controller.hangup(f.as(f.me), dialled)).state, 'active');
  const requested = (await f.row(dialled)).hangupRequestedAt;
  assert.ok(requested);
  await f.controller.hangup(f.as(f.me), dialled);
  assert.deepEqual((await f.row(dialled)).hangupRequestedAt, requested);

  const over = await f.call(f.me, f.tenantId, {
    status: 'ENDED',
    endedAt: new Date(),
    endedBy: 'REMOTE',
    hangupCause: 'NO_ANSWER',
  });
  assert.equal((await f.controller.hangup(f.as(f.me), over)).state, 'not_answered');
  assert.equal((await f.row(over)).hangupRequestedAt, null);
});

test('a tenant without Phone gets 403 for history', async (t) => {
  const f = await fixture(t);
  await f.owner.tenantPlanBinding.update({
    where: { tenantId: f.tenantId },
    data: { entitlements: {} },
  });
  await assert.rejects(f.controller.history(f.as(f.me), undefined, undefined), { status: 403 });
});

/** an inbound row as Telephony writes it for a call to the user's Phone number (#1112 step 3) */
async function inbound(
  f: Awaited<ReturnType<typeof fixture>>,
  user: string,
  values: { status: string; [column: string]: unknown },
) {
  const id = randomUUID();
  await f.owner.phoneCall.create({
    data: {
      tenantId: f.tenantId,
      id,
      userId: user,
      direction: 'INBOUND',
      routeCode: '3001',
      destination: '+66810000001',
      extension: '1001',
      deviceLegUuid: randomUUID(),
      remoteLegUuid: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
      dispatchedAt: new Date(),
      ...values,
    },
  });
  return id;
}

test('an incoming call is my current call, and is history once over', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.controller.current(f.as(f.me)), { call: null });
  const ringing = await inbound(f, f.me, { status: 'DIALING' });
  const current = await f.controller.current(f.as(f.me));
  assert.equal(current.call?.callId, ringing);
  assert.equal(current.call?.direction, 'inbound');
  assert.equal(current.call?.state, 'incoming');
  assert.equal(current.call?.number, '+66810000001');
  // nobody else sees it as theirs
  assert.deepEqual(await f.controller.current(f.as(f.colleague)), { call: null });

  // declining from the screen asks Telephony to end it
  await f.controller.hangup(f.as(f.me), ringing);
  assert.ok((await f.row(ringing)).hangupRequestedAt);

  await f.owner.phoneCall.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: ringing } },
    data: { status: 'ENDED', endedAt: new Date(), endedBy: 'USER', hangupCause: 'NORMAL_CLEARING' },
  });
  const withheld = await inbound(f, f.me, {
    status: 'FAILED',
    failureReason: 'BUSY',
    destination: null,
  });
  assert.deepEqual(await f.controller.current(f.as(f.me)), { call: null });
  const { calls } = await f.controller.history(f.as(f.me));
  const states = Object.fromEntries(calls.map((call) => [call.callId, call]));
  assert.equal(states[ringing]?.state, 'declined');
  assert.equal(states[withheld]?.state, 'missed');
  assert.equal(states[withheld]?.number, null);
});

test('customer work or a live Phone call blocks dialling, under the same lock as incoming calls', async (t) => {
  const f = await fixture(t);
  const controller = new PhoneController(f.application, {
    authorize: async (_actor, input) => ({
      decision: 'ALLOW',
      decisionId: await decision(f, input.clientRequestId),
      reasonCode: 'PHONE_ALLOWED',
      decidedAt: new Date(),
      destination: '+66812345678',
      expiresAt: new Date(Date.now() + 60_000),
    }),
  });
  await inbound(f, f.me, { status: 'DIALING' });
  assert.deepEqual(
    await controller.call(f.as(f.me), { number: '0812345678', clientRequestId: 'req-busy-0001' }),
    { status: 'blocked', reason: 'PHONE_BUSY' },
  );
  await f.owner.agentStateLog.create({
    data: { tenantId: f.tenantId, userId: f.colleague, state: 'ACW' },
  });
  assert.deepEqual(
    await controller.call(f.as(f.colleague), {
      number: '0812345678',
      clientRequestId: 'req-busy-0002',
    }),
    { status: 'blocked', reason: 'PHONE_BUSY' },
  );
  await f.owner.agentStateLog.create({
    data: { tenantId: f.tenantId, userId: f.colleague, state: 'BREAK' },
  });
  const placed = await controller.call(f.as(f.colleague), {
    number: '0812345678',
    clientRequestId: 'req-busy-0003',
  });
  assert.equal(placed.status, 'dialing');
});

/** an ALLOW decision row of Contact Governance for a request of the colleague or me */
async function decision(f: Awaited<ReturnType<typeof fixture>>, clientRequestId: string) {
  const id = randomUUID();
  await f.owner.cgDecisionLog.create({
    data: {
      id,
      tenantId: f.tenantId,
      channel: 'VOICE',
      purpose: 'PHONE_DIRECT',
      source: 'PHONE',
      sourceId: id,
      actionKey: `phone:any:${clientRequestId}`,
      inputHash: 'f'.repeat(64),
      decision: 'ALLOW',
      reasonCode: 'PHONE_ALLOWED',
      policyVersion: 1,
      gate: 'HARD_RESTRICTION',
      trace: [],
    },
  });
  return id;
}
