import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { PhoneCallDispatcher, phoneNumberHash } from './phone-call-dispatcher.js';

const KEY = 'phone-number-hash-key-for-integration-tests';
const applicationUrl =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';

async function fixture(t: TestContext) {
  const owner = new PrismaClient();
  const application = new PrismaClient({ datasources: { db: { url: applicationUrl } } });
  const tenantId = randomUUID();
  const userId = randomUUID();
  t.after(async () => {
    await owner.$executeRaw`DELETE FROM phone_calls WHERE tenant_id = ${tenantId}::uuid`;
    await owner.cgDecisionLog.deleteMany({ where: { tenantId } });
    await owner.user.deleteMany({ where: { tenantId } });
    await owner.tenant.deleteMany({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: `Phone ${tenantId}`,
      slug: `phone-${tenantId}`,
      sipDomain: `${tenantId.slice(0, 8)}.phone.test`,
    },
  });
  await owner.user.create({
    data: {
      id: userId,
      tenantId,
      displayName: 'Employee',
      email: `${userId}@test.invalid`,
      passwordHash: 'unused',
      extension: '1001',
    },
  });
  let clock = new Date();
  const commands: string[] = [];
  const dispatcher = (
    nodeId: string,
    reply: string | Error = '+OK Job-UUID: 11111111-1111-4111-8111-111111111111',
  ) =>
    new PhoneCallDispatcher({
      database: application,
      esl: {
        request: async (command) => {
          commands.push(command);
          if (reply instanceof Error) throw reply;
          return reply;
        },
      },
      nodeId,
      numberHashKey: KEY,
      dialTemplate: 'sofia/external/{number}@kamailio',
      sipDomain: async () => `${tenantId.slice(0, 8)}.phone.test`,
      outbound: async () => ({ callerId: '021000011', allowedCountryCodes: ['66'] }),
      now: () => clock,
      log: () => undefined,
    });

  /** a Contact Governance decision row as PhoneNumberAuthorizationService writes it, and the API's call row */
  async function request(
    clientRequestId: string,
    options: { decision?: 'ALLOW' | 'BLOCK'; hashed?: string; destination?: string } = {},
  ) {
    const decisionId = randomUUID();
    const callId = randomUUID();
    const destination = options.destination ?? '+66812345678';
    await owner.cgDecisionLog.create({
      data: {
        id: decisionId,
        tenantId,
        channel: 'VOICE',
        purpose: 'PHONE_DIRECT',
        source: 'PHONE',
        sourceId: clientRequestId,
        actionKey: `phone:${userId}:${clientRequestId}`,
        inputHash: phoneNumberHash(KEY, tenantId, options.hashed ?? destination),
        decision: options.decision ?? 'ALLOW',
        reasonCode: 'PHONE_ALLOWED',
        policyVersion: 1,
        gate: 'HARD_RESTRICTION',
        trace: [],
        decidedAt: clock,
      },
    });
    await application.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe("SELECT set_config('app.tenant_id', $1, true)", tenantId);
      await transaction.phoneCall.create({
        data: {
          tenantId,
          id: callId,
          userId,
          clientRequestId,
          decisionId,
          destination,
          extension: '1001',
          deviceLegUuid: randomUUID(),
          remoteLegUuid: randomUUID(),
          expiresAt: new Date(clock.getTime() + 60_000),
        },
      });
    });
    return { callId, decisionId };
  }

  const status = async (callId: string) =>
    await owner.phoneCall.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: callId } },
      select: { status: true, failureReason: true, telephonyNodeId: true },
    });

  return {
    tenantId,
    userId,
    owner,
    application,
    commands,
    dispatcher,
    request,
    status,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

test('two nodes racing for the same call dial it once', async (t) => {
  const f = await fixture(t);
  const { callId } = await f.request('req-00000001');
  const [first, second] = await Promise.all([
    f.dispatcher('node-a').dispatch(f.tenantId),
    f.dispatcher('node-b').dispatch(f.tenantId),
  ]);
  assert.equal(first + second, 1);
  assert.equal(f.commands.length, 1);
  assert.equal((await f.status(callId)).status, 'DIALING');
  // a later tick has nothing left to dial
  assert.equal(await f.dispatcher('node-a').dispatch(f.tenantId), 0);
  assert.equal(f.commands.length, 1);
});

test('the API cannot reuse one decision for a second call', async (t) => {
  const f = await fixture(t);
  const { decisionId } = await f.request('req-00000002');
  await assert.rejects(
    f.application.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe(
        "SELECT set_config('app.tenant_id', $1, true)",
        f.tenantId,
      );
      await transaction.phoneCall.create({
        data: {
          tenantId: f.tenantId,
          id: randomUUID(),
          userId: f.userId,
          clientRequestId: 'req-00000003',
          decisionId,
          destination: '+66812345678',
          extension: '1001',
          deviceLegUuid: randomUUID(),
          remoteLegUuid: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    }),
    /phone_calls_decision_key|Unique constraint/,
  );
});

test('a blocked, stale or other-number decision never reaches FreeSWITCH', async (t) => {
  const f = await fixture(t);
  const blocked = await f.request('req-00000004', { decision: 'BLOCK' });
  const swapped = await f.request('req-00000005', { hashed: '+66899999999' });
  assert.equal(await f.dispatcher('node-a').dispatch(f.tenantId, 10), 0);
  const stale = await f.request('req-00000006');
  f.advance(60_001);
  assert.equal(await f.dispatcher('node-a').dispatch(f.tenantId, 10), 0);
  assert.equal(f.commands.length, 0);
  assert.deepEqual(await f.status(blocked.callId), {
    status: 'FAILED',
    failureReason: 'DECISION_NOT_ALLOWED',
    telephonyNodeId: 'node-a',
  });
  assert.equal((await f.status(swapped.callId)).failureReason, 'NUMBER_MISMATCH');
  assert.equal((await f.status(stale.callId)).failureReason, 'DECISION_EXPIRED');
});

test('an originate FreeSWITCH rejects is marked failed and not retried', async (t) => {
  const f = await fixture(t);
  const { callId } = await f.request('req-00000007');
  assert.equal(await f.dispatcher('node-a', '-ERR NO_ROUTE').dispatch(f.tenantId), 0);
  assert.deepEqual(await f.status(callId), {
    status: 'FAILED',
    failureReason: 'ORIGINATE_REJECTED',
    telephonyNodeId: 'node-a',
  });
  assert.equal(await f.dispatcher('node-a').dispatch(f.tenantId), 0);
  assert.equal(f.commands.length, 1);
});

test('the app role cannot rewrite the destination of a call', async (t) => {
  const f = await fixture(t);
  const { callId } = await f.request('req-00000008');
  await assert.rejects(
    f.application.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe(
        "SELECT set_config('app.tenant_id', $1, true)",
        f.tenantId,
      );
      await transaction.$executeRaw`UPDATE phone_calls SET destination = '+66899999999' WHERE id = ${callId}::uuid`;
    }),
    /permission denied/,
  );
});

test('a device that does not answer fails the call when FreeSWITCH reports the job', async (t) => {
  const f = await fixture(t);
  const { callId } = await f.request('req-00000009');
  const node = f.dispatcher('node-a');
  assert.equal(await node.dispatch(f.tenantId), 1);
  await node.backgroundJob('11111111-1111-4111-8111-111111111111', '-ERR NO_ANSWER\n');
  assert.deepEqual(await f.status(callId), {
    status: 'FAILED',
    failureReason: 'ORIGINATE_NO_ANSWER',
    telephonyNodeId: 'node-a',
  });
});

test('an answered device keeps the call dialing, and a lost reply is unconfirmed, not retried', async (t) => {
  const f = await fixture(t);
  const answered = await f.request('req-00000010');
  const node = f.dispatcher('node-a');
  await node.dispatch(f.tenantId);
  await node.backgroundJob('11111111-1111-4111-8111-111111111111', '+OK 2a6b\n');
  assert.equal((await f.status(answered.callId)).status, 'DIALING');

  const lost = await f.request('req-00000011');
  assert.equal(await f.dispatcher('node-b', new Error('ESL timeout')).dispatch(f.tenantId), 0);
  assert.equal((await f.status(lost.callId)).failureReason, 'ORIGINATE_UNCONFIRMED');
  assert.equal(await f.dispatcher('node-a').dispatch(f.tenantId), 0);
});
