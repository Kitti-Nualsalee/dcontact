import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { PhoneCallDispatcher, phoneNumberHash } from './phone-call-dispatcher.js';
import { PhoneCallOutcomes } from './phone-call-outcomes.js';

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

/** a dialled call and the outcome recorder of its node, with a FreeSWITCH that knows the listed live legs */
async function dialled(t: TestContext, clientRequestId: string) {
  const f = await fixture(t);
  const { callId } = await f.request(clientRequestId);
  assert.equal(await f.dispatcher('node-a').dispatch(f.tenantId), 1);
  const legs = await f.owner.phoneCall.findUniqueOrThrow({
    where: { tenantId_id: { tenantId: f.tenantId, id: callId } },
    select: { deviceLegUuid: true, remoteLegUuid: true },
  });
  const live = new Set<string>();
  const esl: string[] = [];
  let clock = Date.now();
  const outcomes = new PhoneCallOutcomes({
    database: f.application,
    esl: {
      request: async (command) => {
        esl.push(command);
        const [, action, leg] = command.split(' ');
        if (action === 'uuid_exists') return String(live.has(leg));
        if (action === 'uuid_kill') live.delete(leg);
        return '+OK';
      },
    },
    nodeId: 'node-a',
    now: () => clock,
    log: () => undefined,
  });
  const base = { tenantId: f.tenantId, callId };
  const answer = (legUuid: string) => outcomes.event({ kind: 'answer', ...base, legUuid });
  const hangup = (legUuid: string, cause: string, farEndHungUp = false) =>
    outcomes.event({ kind: 'hangup', ...base, legUuid, cause, farEndHungUp });
  const row = () =>
    f.owner.phoneCall.findUniqueOrThrow({
      where: { tenantId_id: { tenantId: f.tenantId, id: callId } },
      select: {
        status: true,
        deviceAnsweredAt: true,
        answeredAt: true,
        endedAt: true,
        hangupCause: true,
        endedBy: true,
        failureReason: true,
      },
    });
  return {
    ...f,
    callId,
    ...legs,
    live,
    esl,
    outcomes,
    answer,
    hangup,
    row,
    later(ms: number) {
      clock += ms;
    },
  };
}

test('an answered call ended by the number is history with who ended it', async (t) => {
  const c = await dialled(t, 'req-00000020');
  await c.answer(c.deviceLegUuid);
  assert.ok((await c.row()).deviceAnsweredAt);
  assert.equal((await c.row()).status, 'DIALING');
  await c.answer(c.remoteLegUuid);
  assert.equal((await c.row()).status, 'ANSWERED');
  await c.hangup(c.remoteLegUuid, 'NORMAL_CLEARING', true);
  await c.hangup(c.deviceLegUuid, 'NORMAL_CLEARING');
  await c.answer(c.remoteLegUuid); // a late event does not move it back
  const row = await c.row();
  assert.equal(row.status, 'ENDED');
  assert.equal(row.endedBy, 'REMOTE');
  assert.equal(row.hangupCause, 'NORMAL_CLEARING');
  assert.ok(row.answeredAt && row.endedAt && row.endedAt >= row.answeredAt);
});

test('the user hanging up an answered call, or cancelling before the number answers', async (t) => {
  const answered = await dialled(t, 'req-00000021');
  await answered.answer(answered.deviceLegUuid);
  await answered.answer(answered.remoteLegUuid);
  await answered.hangup(answered.remoteLegUuid, 'NORMAL_CLEARING', false);
  assert.equal((await answered.row()).endedBy, 'USER');

  const cancelled = await dialled(t, 'req-00000022');
  cancelled.live.add(cancelled.remoteLegUuid); // the number is ringing
  await cancelled.answer(cancelled.deviceLegUuid);
  await cancelled.hangup(cancelled.deviceLegUuid, 'NORMAL_CLEARING', true);
  assert.equal((await cancelled.row()).status, 'DIALING'); // the number's leg reports the end
  await cancelled.hangup(cancelled.remoteLegUuid, 'ORIGINATOR_CANCEL');
  const row = await cancelled.row();
  assert.equal(row.status, 'ENDED');
  assert.equal(row.endedBy, 'USER');
  assert.equal(row.answeredAt, null);
});

test('a number that does not answer, and a user who declines on the phone', async (t) => {
  const unanswered = await dialled(t, 'req-00000023');
  await unanswered.answer(unanswered.deviceLegUuid);
  await unanswered.hangup(unanswered.remoteLegUuid, 'NO_ANSWER');
  assert.deepEqual(
    { ...(await unanswered.row()), deviceAnsweredAt: null, endedAt: null },
    {
      status: 'ENDED',
      deviceAnsweredAt: null,
      answeredAt: null,
      endedAt: null,
      hangupCause: 'NO_ANSWER',
      endedBy: 'REMOTE',
      failureReason: null,
    },
  );

  const declined = await dialled(t, 'req-00000024');
  await declined.hangup(declined.deviceLegUuid, 'CALL_REJECTED');
  // one device declining leaves the call dialing: another device of the fork may still ring
  assert.equal((await declined.row()).status, 'DIALING');
  // FreeSWITCH's -ERR for the originate comes once no device rings, and ends the call
  await declined.outcomes.originateError(declined.tenantId, declined.callId, 'CALL_REJECTED');
  const row = await declined.row();
  assert.equal(row.status, 'ENDED');
  assert.equal(row.endedBy, 'USER');

  // the other order: the -ERR first, then the leg's event, gives the same result
  const rejectedFirst = await dialled(t, 'req-00000030');
  await rejectedFirst.outcomes.originateError(
    rejectedFirst.tenantId,
    rejectedFirst.callId,
    'CALL_REJECTED',
  );
  await rejectedFirst.hangup(rejectedFirst.deviceLegUuid, 'CALL_REJECTED');
  assert.deepEqual(
    [(await rejectedFirst.row()).status, (await rejectedFirst.row()).endedBy],
    ['ENDED', 'USER'],
  );
  // a phone that is not registered fails the call, whichever comes first
  const unregistered = await dialled(t, 'req-00000031');
  await unregistered.hangup(unregistered.deviceLegUuid, 'USER_NOT_REGISTERED');
  await unregistered.outcomes.originateError(
    unregistered.tenantId,
    unregistered.callId,
    'USER_NOT_REGISTERED',
  );
  assert.deepEqual(
    [(await unregistered.row()).status, (await unregistered.row()).failureReason],
    ['FAILED', 'ORIGINATE_USER_NOT_REGISTERED'],
  );
});

test('a second device of the fork answering, and hanging up by the call variable', async (t) => {
  // the user's devices ring as one fork, so the answering leg has a uuid FreeSWITCH picked
  const c = await dialled(t, 'req-00000029');
  const second = randomUUID();
  await c.answer(second);
  await c.answer(c.remoteLegUuid);
  const answered = await c.row();
  assert.equal(answered.status, 'ANSWERED');
  assert.ok(answered.deviceAnsweredAt);
  c.live.add(second).add(c.remoteLegUuid);
  await c.owner.$executeRaw`UPDATE phone_calls SET hangup_requested_at = now()
    WHERE tenant_id = ${c.tenantId}::uuid AND id = ${c.callId}::uuid`;
  await c.outcomes.maintain(c.tenantId);
  assert.ok(c.esl.includes(`api uuid_kill ${c.remoteLegUuid} NORMAL_CLEARING`));
  // the answering device's uuid is not known to the row: it is stopped by the call's variable
  assert.ok(c.esl.includes(`api hupall NORMAL_CLEARING dcontact_phone_call_id ${c.callId}`));
});

test('a hang up request kills the live legs, and ends a call whose legs are already gone', async (t) => {
  const c = await dialled(t, 'req-00000025');
  await c.answer(c.deviceLegUuid);
  await c.answer(c.remoteLegUuid);
  c.live.add(c.deviceLegUuid).add(c.remoteLegUuid);
  await c.owner.$executeRaw`UPDATE phone_calls SET hangup_requested_at = now()
    WHERE tenant_id = ${c.tenantId}::uuid AND id = ${c.callId}::uuid`;
  await c.outcomes.maintain(c.tenantId);
  assert.deepEqual(
    c.esl.filter((command) => command.includes('uuid_kill')),
    [
      `api uuid_kill ${c.remoteLegUuid} NORMAL_CLEARING`,
      `api uuid_kill ${c.deviceLegUuid} NORMAL_CLEARING`,
    ],
  );
  await c.outcomes.maintain(c.tenantId); // not sent again within the retry window
  assert.equal(c.esl.filter((command) => command.includes('uuid_kill')).length, 2);
  await c.hangup(c.remoteLegUuid, 'NORMAL_CLEARING', true);
  assert.equal((await c.row()).endedBy, 'USER');

  const gone = await dialled(t, 'req-00000026');
  await gone.owner.$executeRaw`UPDATE phone_calls SET hangup_requested_at = now()
    WHERE tenant_id = ${gone.tenantId}::uuid AND id = ${gone.callId}::uuid`;
  // just dialled: FreeSWITCH may not have created the legs yet, so it is not concluded
  await gone.outcomes.maintain(gone.tenantId);
  assert.equal((await gone.row()).status, 'DIALING');
  await gone.owner.$executeRaw`UPDATE phone_calls SET dispatched_at = now() - interval '6 seconds'
    WHERE tenant_id = ${gone.tenantId}::uuid AND id = ${gone.callId}::uuid`;
  await gone.outcomes.maintain(gone.tenantId);
  const row = await gone.row();
  assert.equal(row.status, 'ENDED');
  assert.equal(row.endedBy, 'USER');
});

test('a stale call with no leg left is closed, and history older than 180 days is deleted', async (t) => {
  const c = await dialled(t, 'req-00000027');
  await c.owner.$executeRaw`UPDATE phone_calls SET dispatched_at = now() - interval '4 minutes'
    WHERE tenant_id = ${c.tenantId}::uuid AND id = ${c.callId}::uuid`;
  await c.outcomes.maintain(c.tenantId);
  assert.deepEqual(
    { status: (await c.row()).status, failureReason: (await c.row()).failureReason },
    { status: 'FAILED', failureReason: 'NO_RESULT' },
  );

  const old = await c.request('req-00000028');
  const recent = await c.request('req-00000029');
  await c.owner.$executeRaw`UPDATE phone_calls SET created_at = now() - interval '181 days'
    WHERE tenant_id = ${c.tenantId}::uuid AND id = ${old.callId}::uuid`;
  await c.owner.$executeRaw`UPDATE phone_calls SET created_at = now() - interval '179 days'
    WHERE tenant_id = ${c.tenantId}::uuid AND id = ${recent.callId}::uuid`;
  c.later(2 * 60 * 60_000);
  await c.outcomes.maintain(c.tenantId);
  const left = await c.owner.phoneCall.findMany({
    where: { tenantId: c.tenantId },
    select: { id: true },
  });
  assert.deepEqual(left.map((call) => call.id).sort(), [c.callId, recent.callId].sort());
});

test('another device of the same extension answers, and a bridge that never starts', async (t) => {
  const c = await dialled(t, 'req-00000032');
  const otherDevice = randomUUID();
  await c.answer(otherDevice);
  await c.hangup(c.deviceLegUuid, 'LOSE_RACE');
  assert.equal((await c.row()).status, 'DIALING');
  assert.ok((await c.row()).deviceAnsweredAt);
  await c.answer(c.remoteLegUuid);
  assert.equal((await c.row()).status, 'ANSWERED');

  // the user's phone answered and hung up, and the number's leg was never created
  const noBridge = await dialled(t, 'req-00000033');
  await noBridge.answer(noBridge.deviceLegUuid);
  await noBridge.hangup(noBridge.deviceLegUuid, 'NORMAL_CLEARING', true);
  assert.deepEqual(
    [(await noBridge.row()).status, (await noBridge.row()).endedBy],
    ['ENDED', 'USER'],
  );
  // while the number's leg exists, its own event ends the call
  const ringing = await dialled(t, 'req-00000034');
  ringing.live.add(ringing.remoteLegUuid);
  await ringing.answer(ringing.deviceLegUuid);
  await ringing.hangup(ringing.deviceLegUuid, 'NORMAL_CLEARING', true);
  assert.equal((await ringing.row()).status, 'DIALING');
});
