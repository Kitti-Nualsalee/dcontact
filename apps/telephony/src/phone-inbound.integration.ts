import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { PhoneCallOutcomes } from './phone-call-outcomes.js';
import { PhoneInbound } from './phone-inbound.js';
import type { PushResult } from './fcm-push.js';
import { PhoneWake } from './phone-wake.js';

const applicationUrl =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';
const JOB = '22222222-2222-4222-8222-222222222222';

async function fixture(
  t: TestContext,
  options: {
    extension?: string | null;
    entitled?: boolean;
    /** #1112 push: what FCM answers, and what happens each time the wake waits */
    push?: { result?: PushResult; onWait?: (waits: number) => Promise<void> };
  } = {},
) {
  const owner = new PrismaClient();
  const application = new PrismaClient({ datasources: { db: { url: applicationUrl } } });
  const tenantId = randomUUID();
  const userId = randomUUID();
  const sipDomain = `${tenantId.slice(0, 8)}.inbound.test`;
  t.after(async () => {
    await owner.$executeRaw`DELETE FROM phone_calls WHERE tenant_id = ${tenantId}::uuid`;
    await owner.$executeRaw`DELETE FROM phone_inbound_routes WHERE tenant_id = ${tenantId}::uuid`;
    await owner.$executeRaw`DELETE FROM agent_voice_devices WHERE tenant_id = ${tenantId}::uuid`;
    await owner.agentStateLog.deleteMany({ where: { tenantId } });
    await owner.tenantPlanBinding.deleteMany({ where: { tenantId } });
    await owner.inboundBlockRule.deleteMany({ where: { tenantId } });
    await owner.user.deleteMany({ where: { tenantId } });
    await owner.tenant.deleteMany({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  await owner.tenant.create({
    data: { id: tenantId, name: `Inbound ${tenantId}`, slug: `inbound-${tenantId}`, sipDomain },
  });
  await owner.user.create({
    data: {
      id: userId,
      tenantId,
      displayName: 'Employee',
      email: `${userId}@test.invalid`,
      passwordHash: 'unused',
      extension: options.extension === undefined ? '1001' : options.extension,
    },
  });
  if (options.entitled !== false)
    await owner.tenantPlanBinding.create({
      data: {
        tenantId,
        planCode: 'starter',
        planVersion: 1,
        snapshotDigest: 'a'.repeat(64),
        entitlements: { module_phone: true },
        provisioningRequestId: randomUUID(),
      },
    });
  await owner.$executeRaw`
    INSERT INTO phone_inbound_routes (tenant_id, route_code, user_id, updated_by_subject, reason)
    VALUES (${tenantId}::uuid, '3001', ${userId}::uuid, 'operator', 'integration test')`;

  const commands: string[] = [];
  /** what the fake FreeSWITCH does: `originate` = reply, throw, or run a hook before replying */
  const behaviour: { originate?: 'lost'; beforeReply?: () => void; exists?: Set<string> } = {};
  const esl = {
    request: async (command: string) => {
      commands.push(command);
      if (command.startsWith('bgapi')) {
        if (behaviour.originate === 'lost') throw new Error('ESL_TIMEOUT');
        behaviour.beforeReply?.();
        return `+OK Job-UUID: ${JOB}`;
      }
      if (command.startsWith('api uuid_exists'))
        return behaviour.exists?.has(command.split(' ')[2]!) ? 'true' : 'false';
      return '+OK';
    },
  };
  const pushes: Array<{ token: string; callId: string }> = [];
  const releases: Array<{ token: string; callId: string }> = [];
  let clock = 0;
  let waits = 0;
  const wake = options.push
    ? new PhoneWake({
        database: application,
        sender: {
          phoneCall: async (token, callId) => {
            pushes.push({ token, callId });
            commands.push(`push ${token}`);
            return options.push!.result ?? 'SENT';
          },
          phoneCallEnded: async (token, callId) => {
            releases.push({ token, callId });
            return 'SENT';
          },
        },
        releaseSleep: () => new Promise((resolve) => setTimeout(resolve, 10)),
        waitMs: 5_000,
        pollMs: 500,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          await options.push!.onWait?.(++waits);
        },
        log: () => undefined,
      })
    : undefined;
  const inbound = new PhoneInbound({
    database: application,
    esl,
    nodeId: 'node-a',
    tenantBySipDomain: async (domain) => (domain === sipDomain ? tenantId : undefined),
    ...(wake ? { wake } : {}),
    log: () => undefined,
  });
  const outcomes = new PhoneCallOutcomes({
    database: application,
    esl,
    nodeId: 'node-a',
    log: () => undefined,
  });
  const park = (callerUuid = randomUUID(), routeCode = '3001') => ({
    callerUuid,
    routeCode,
    sipDomain,
    callerNumber: '0810000001',
  });
  const rows = () =>
    owner.phoneCall.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
  return {
    owner,
    application,
    tenantId,
    userId,
    sipDomain,
    commands,
    behaviour,
    inbound,
    outcomes,
    park,
    rows,
    pushes,
    /** the "stop ringing" pushes, sent once the call leaves DIALING */
    releases,
    /** a mobile D-Phone of the user: asleep (no connection) unless `connected` */
    mobile: async (
      input: {
        token?: string | null;
        connected?: boolean;
        kind?: string;
        /** how long ago the token was reported, and the device last heard from */
        tokenAgeDays?: number;
        seenAgoSeconds?: number;
      } = {},
    ) => {
      const id = randomUUID();
      await owner.$executeRaw`
        INSERT INTO agent_voice_devices (tenant_id, id, user_id, kind, label, app_version, last_seen_at,
          push_token, push_token_updated_at, connection_id, connected_at)
        VALUES (${tenantId}::uuid, ${id}::uuid, ${userId}::uuid, ${input.kind ?? 'mobile'}, 'Phone', '1.0',
          clock_timestamp() - ${input.seenAgoSeconds ?? 0} * interval '1 second',
          ${input.token === undefined ? `token-${id}` : input.token},
          clock_timestamp() - ${input.tokenAgeDays ?? 0} * interval '1 day',
          ${input.connected ? randomUUID() : null}::uuid, ${input.connected ? new Date() : null})`;
      return id;
    },
    /** the woken app came online and registered its Phone line */
    online: (deviceId: string) =>
      owner.$executeRaw`
        UPDATE agent_voice_devices SET connection_id = gen_random_uuid(), connected_at = clock_timestamp(),
          status = '{"sip":"REGISTERED","microphone":"READY","call":"IDLE","muted":false}'::jsonb
        WHERE tenant_id = ${tenantId}::uuid AND id = ${deviceId}::uuid`,
  };
}

test('a call to a Phone number rings the assigned user once, and answering bridges the caller', async (t) => {
  const f = await fixture(t);
  const park = f.park();
  await f.inbound.park(park);
  // a repeated park event of the same caller channel does not ring again
  await f.inbound.park(park);
  const [call, ...others] = await f.rows();
  assert.equal(others.length, 0);
  assert.equal(call.direction, 'INBOUND');
  assert.equal(call.status, 'DIALING');
  assert.equal(call.destination, '+66810000001');
  assert.equal(call.decisionId, null);
  assert.equal(call.remoteLegUuid, park.callerUuid);
  assert.equal(f.commands.filter((command) => command.startsWith('bgapi originate')).length, 1);
  assert.ok(
    f.commands.some((command) =>
      command.startsWith(
        `api uuid_setvar_multi ${park.callerUuid} dcontact_phone_call_id=${call.id};`,
      ),
    ),
  );

  const device = randomUUID();
  await f.outcomes.event({
    kind: 'answer',
    tenantId: f.tenantId,
    callId: call.id,
    legUuid: device,
  });
  assert.ok(f.commands.includes(`api uuid_answer ${park.callerUuid}`));
  assert.ok(f.commands.includes(`api uuid_bridge ${park.callerUuid} ${device}`));
  await f.outcomes.event({
    kind: 'answer',
    tenantId: f.tenantId,
    callId: call.id,
    legUuid: park.callerUuid,
  });
  await f.outcomes.event({
    kind: 'hangup',
    tenantId: f.tenantId,
    callId: call.id,
    legUuid: park.callerUuid,
    cause: 'NORMAL_CLEARING',
    farEndHungUp: true,
  });
  const [ended] = await f.rows();
  assert.equal(ended.status, 'ENDED');
  assert.ok(ended.deviceAnsweredAt && ended.answeredAt);
  assert.equal(ended.endedBy, 'REMOTE');
});

test('declined at the device: the caller hears busy and the user sees a declined call', async (t) => {
  const f = await fixture(t);
  const park = f.park();
  await f.inbound.park(park);
  const [call] = await f.rows();
  // one of several devices stops ringing: not the end of the call
  await f.outcomes.event({
    kind: 'hangup',
    tenantId: f.tenantId,
    callId: call.id,
    legUuid: randomUUID(),
    cause: 'NO_USER_RESPONSE',
    farEndHungUp: true,
  });
  assert.equal((await f.rows())[0].status, 'DIALING');
  await f.outcomes.originateError(f.tenantId, call.id, 'NO_USER_RESPONSE');
  const [ended] = await f.rows();
  assert.equal(ended.status, 'ENDED');
  assert.equal(ended.endedBy, 'USER');
  assert.equal(ended.answeredAt, null);
  assert.ok(f.commands.includes(`api uuid_kill ${park.callerUuid} USER_BUSY`));
});

test('the caller hangs up first: missed, and every ringing device stops', async (t) => {
  const f = await fixture(t);
  const park = f.park();
  await f.inbound.park(park);
  const [call] = await f.rows();
  await f.outcomes.event({
    kind: 'hangup',
    tenantId: f.tenantId,
    callId: call.id,
    legUuid: park.callerUuid,
    cause: 'NORMAL_CLEARING',
    farEndHungUp: true,
  });
  assert.ok(f.commands.includes(`api hupall ORIGINATOR_CANCEL dcontact_phone_call_id ${call.id}`));
  // the originate's late result changes nothing
  await f.outcomes.originateError(f.tenantId, call.id, 'ORIGINATOR_CANCEL');
  const [ended] = await f.rows();
  assert.equal(ended.status, 'ENDED');
  assert.equal(ended.endedBy, 'REMOTE');
  assert.equal(ended.deviceAnsweredAt, null);
});

test('customer work comes first: a ready Agent does not ring and sees a missed call', async (t) => {
  const f = await fixture(t);
  await f.owner.agentStateLog.create({
    data: { tenantId: f.tenantId, userId: f.userId, state: 'AVAILABLE' },
  });
  const park = f.park();
  await f.inbound.park(park);
  const [call] = await f.rows();
  assert.equal(call.status, 'FAILED');
  assert.equal(call.failureReason, 'BUSY');
  assert.ok(f.commands.includes(`api uuid_kill ${park.callerUuid} USER_BUSY`));
  assert.equal(f.commands.filter((command) => command.startsWith('bgapi')).length, 0);
});

test('#1327 a blocked caller is refused: nobody rings and nobody sees a missed call', async (t) => {
  const f = await fixture(t);
  await f.owner.inboundBlockRule.create({
    data: {
      tenantId: f.tenantId,
      kind: 'NUMBER',
      value: '+66810000001',
      effect: 'BLOCK',
      reason: 'test',
      createdByUserId: f.userId,
    },
  });
  const park = f.park();
  await f.inbound.park(park);
  assert.equal((await f.rows()).length, 0);
  assert.deepEqual(f.commands, [`api uuid_kill ${park.callerUuid} CALL_REJECTED`]);
  const [rule] = await f.owner.inboundBlockRule.findMany({ where: { tenantId: f.tenantId } });
  assert.equal(rule.hitCount, 1);
});

test('a user already on a Phone call is busy for a second one', async (t) => {
  const f = await fixture(t);
  await f.inbound.park(f.park());
  await f.inbound.park(f.park());
  const [first, second] = await f.rows();
  assert.equal(first.status, 'DIALING');
  assert.equal(second.status, 'FAILED');
  assert.equal(second.failureReason, 'BUSY');
});

test('an unknown code, another tenant’s domain or a tenant without Phone never rings anyone', async (t) => {
  const f = await fixture(t);
  const unknown = f.park(randomUUID(), '3999');
  await f.inbound.park(unknown);
  await f.inbound.park({ ...f.park(), sipDomain: 'other.tenant.test' });
  assert.equal((await f.rows()).length, 0);
  assert.ok(f.commands.includes(`api uuid_kill ${unknown.callerUuid} UNALLOCATED_NUMBER`));

  const off = await fixture(t, { entitled: false });
  await off.inbound.park(off.park());
  const [missed] = await off.rows();
  assert.equal(missed.status, 'FAILED');
  assert.equal(missed.failureReason, 'PHONE_NOT_AVAILABLE');
});

test('a user without a SIP extension gets a missed call kept without one', async (t) => {
  const f = await fixture(t, { extension: null });
  await f.inbound.park(f.park());
  const [missed] = await f.rows();
  assert.equal(missed.status, 'FAILED');
  assert.equal(missed.failureReason, 'DEVICE_NOT_AVAILABLE');
  assert.equal(missed.extension, null);
});

test('the application cannot assign Phone numbers, and sees only its tenant’s', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.application.$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT set_config('app.tenant_id', ${f.tenantId}, true)`;
      await transaction.$executeRaw`
        UPDATE phone_inbound_routes SET user_id = user_id WHERE tenant_id = ${f.tenantId}::uuid`;
    }),
  );
  const other = await f.application.$transaction(async (transaction) => {
    await transaction.$executeRaw`SELECT set_config('app.tenant_id', ${randomUUID()}, true)`;
    return transaction.$queryRaw<unknown[]>`
      SELECT 1 FROM phone_inbound_routes WHERE tenant_id = ${f.tenantId}::uuid`;
  });
  assert.equal(other.length, 0);
});

test('a result that beats the originate reply (phone not registered) still ends the call', async (t) => {
  const f = await fixture(t);
  // the event socket delivers the job result before the command socket delivers the reply
  f.behaviour.beforeReply = () => f.inbound.rememberResult(JOB, '-ERR USER_NOT_REGISTERED\n');
  const results: string[] = [];
  f.inbound.onEarlyResult = async (job, body) => {
    results.push(body);
    await f.outcomes.originateError(job.tenantId, job.callId, 'USER_NOT_REGISTERED');
  };
  const park = f.park();
  await f.inbound.park(park);
  assert.equal(results.length, 1);
  assert.equal(f.inbound.takeJob(JOB), undefined);
  const [call] = await f.rows();
  assert.equal(call.status, 'ENDED');
  assert.equal(call.endedBy, 'SYSTEM');
  assert.ok(f.commands.includes(`api uuid_kill ${park.callerUuid} NO_ANSWER`));
});

test('an originate whose reply is lost stops any device it may ring and refuses the caller', async (t) => {
  const f = await fixture(t);
  f.behaviour.originate = 'lost';
  const park = f.park();
  await f.inbound.park(park);
  const [call] = await f.rows();
  assert.equal(call.status, 'FAILED');
  assert.ok(f.commands.includes(`api hupall NORMAL_CLEARING dcontact_phone_call_id ${call.id}`));
  assert.ok(f.commands.includes(`api uuid_kill ${park.callerUuid} TEMPORARY_FAILURE`));
});

test('declining from the screen: the caller hears busy and the call is declined', async (t) => {
  const f = await fixture(t);
  const park = f.park();
  await f.inbound.park(park);
  const [call] = await f.rows();
  f.behaviour.exists = new Set([park.callerUuid, call.deviceLegUuid]);
  await f.owner.$executeRaw`
    UPDATE phone_calls SET hangup_requested_at = clock_timestamp(), dispatched_at = clock_timestamp() - interval '10 seconds'
    WHERE tenant_id = ${f.tenantId}::uuid AND id = ${call.id}::uuid`;
  await f.outcomes.maintain(f.tenantId);
  assert.ok(f.commands.includes(`api uuid_kill ${park.callerUuid} USER_BUSY`));
  assert.ok(f.commands.includes(`api uuid_kill ${call.deviceLegUuid} NORMAL_CLEARING`));
  // the devices ring with uuids FreeSWITCH picks: they are stopped by the call's variable, after the caller
  const busy = f.commands.indexOf(`api uuid_kill ${park.callerUuid} USER_BUSY`);
  const devices = f.commands.indexOf(
    `api hupall NORMAL_CLEARING dcontact_phone_call_id ${call.id}`,
  );
  assert.ok(busy >= 0 && devices > busy);
  await f.outcomes.event({
    kind: 'hangup',
    tenantId: f.tenantId,
    callId: call.id,
    legUuid: park.callerUuid,
    cause: 'USER_BUSY',
    farEndHungUp: false,
  });
  const [ended] = await f.rows();
  assert.equal(ended.status, 'ENDED');
  assert.equal(ended.endedBy, 'USER');
});

test('#1112 push: a mobile in the background is woken first, and the devices ring once it registered', async (t) => {
  let mobile = '';
  const f = await fixture(t, {
    push: {
      onWait: async (waits) => {
        // still waking on the first check; online with SIP registered by the second
        if (waits === 2) await f.online(mobile);
      },
    },
  });
  const caller = randomUUID();
  f.behaviour.exists = new Set([caller]);
  mobile = await f.mobile();
  await f.mobile({ kind: 'desktop', token: 'not-a-mobile' });
  await f.mobile({ connected: true, token: 'already-online' });
  await f.mobile({ token: null });
  await f.inbound.park(f.park(caller));
  const [call] = await f.rows();
  assert.deepEqual(f.pushes, [{ token: `token-${mobile}`, callId: call!.id }]);
  const push = f.commands.indexOf(`push token-${mobile}`);
  const originate = f.commands.findIndex((command) => command.startsWith('bgapi originate'));
  assert.ok(push >= 0 && originate > push, 'the push goes out before the devices ring');
  assert.equal(call!.status, 'DIALING');
});

test('#1112 push: a woken phone stops ringing once the call is answered on another device', async (t) => {
  const f = await fixture(t, { push: {} });
  const caller = randomUUID();
  f.behaviour.exists = new Set([caller]);
  const mobile = await f.mobile();
  await f.inbound.park(f.park(caller));
  const [call] = await f.rows();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(f.releases, [], 'nothing stops while the call still rings');
  await f.owner.$executeRaw`
    UPDATE phone_calls SET status = 'ANSWERED', answered_at = clock_timestamp() WHERE id = ${call!.id}::uuid`;
  for (let i = 0; i < 100 && !f.releases.length; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(f.releases, [{ token: `token-${mobile}`, callId: call!.id }]);
});

test('#1112 push: a mobile that does not wake in time does not hold the call back for good', async (t) => {
  const f = await fixture(t, { push: {} });
  const caller = randomUUID();
  f.behaviour.exists = new Set([caller]);
  await f.mobile();
  await f.inbound.park(f.park(caller));
  assert.equal(f.commands.filter((command) => command.startsWith('bgapi originate')).length, 1);
});

test('#1112 push: the caller hanging up while the mobile wakes rings nobody', async (t) => {
  const caller = randomUUID();
  const f = await fixture(t, {
    push: {
      // the caller's hangup event is still queued behind the wake: only FreeSWITCH knows it is gone
      onWait: async () => void f.behaviour.exists!.delete(caller),
    },
  });
  f.behaviour.exists = new Set([caller]);
  await f.mobile();
  await f.inbound.park(f.park(caller));
  assert.equal(f.commands.filter((command) => command.startsWith('bgapi originate')).length, 0);
});

test('#1112 push: a token FCM no longer knows is forgotten and the call rings at once', async (t) => {
  const f = await fixture(t, { push: { result: 'UNREGISTERED' } });
  const mobile = await f.mobile();
  await f.inbound.park(f.park());
  assert.equal(f.commands.filter((command) => command.startsWith('bgapi originate')).length, 1);
  const [device] = await f.owner.agentVoiceDevice.findMany({
    where: { tenantId: f.tenantId, id: mobile },
  });
  assert.equal(device!.pushToken, null);
});

test('#1112 push: a token not reported for a month is left alone; a frozen connection counts as asleep', async (t) => {
  const f = await fixture(t, { push: {} });
  const caller = randomUUID();
  f.behaviour.exists = new Set([caller]);
  await f.mobile({ token: 'old', tokenAgeDays: 31 });
  await f.mobile({ token: 'online', connected: true, seenAgoSeconds: 5 });
  await f.mobile({ token: 'frozen', connected: true, seenAgoSeconds: 120 });
  await f.inbound.park(f.park(caller));
  assert.deepEqual(
    f.pushes.map((push) => push.token),
    ['frozen'],
  );
});
