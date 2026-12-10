import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma, type PrismaClient } from '@d-contact/db';
import { PhoneRequestConflictError, type PhoneAuthorization } from '@d-contact/contact-governance';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import {
  PhoneController,
  normalizePhoneInput,
  phoneBlockReason,
  phoneCallState,
  type PhoneAuthorizer,
} from './phone-api.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000002';

interface Options {
  entitlements?: unknown;
  activeUser?: boolean;
  extension?: string | null;
  role?: string;
  agentState?: string;
}

interface Row {
  id: string;
  decisionId: string;
  userId: string;
  status: string;
  destination: string;
}

const rows: Row[] = [];

function database(options: Options): PrismaClient {
  const transaction = {
    $executeRawUnsafe: async () => 0,
    // the per-user Phone lock and what holds the user's voice (lockPhoneVoiceState)
    $executeRaw: async () => 0,
    $queryRaw: async () => [
      { agentState: options.agentState ?? null, customerWork: false, phoneCallLive: false },
    ],
    tenantPlanBinding: {
      findUnique: async () =>
        options.entitlements === undefined ? null : { entitlements: options.entitlements },
    },
    user: {
      findFirst: async () =>
        options.activeUser === false
          ? null
          : {
              extension: options.extension === undefined ? '1001' : options.extension,
              role: options.role ?? 'AGENT',
            },
    },
    phoneCall: {
      findFirst: async ({ where }: { where: { decisionId: string; userId: string } }) =>
        rows.find((row) => row.decisionId === where.decisionId && row.userId === where.userId) ??
        null,
      create: async ({ data }: { data: Row }) => {
        if (rows.some((row) => row.decisionId === data.decisionId))
          throw new Prisma.PrismaClientKnownRequestError('unique', {
            code: 'P2002',
            clientVersion: 'test',
          });
        const row = { ...data, status: 'PENDING' };
        rows.push(row);
        return { id: row.id, status: row.status };
      },
    },
  };
  return {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(transaction),
  } as unknown as PrismaClient;
}

function request(): AuthenticatedGatewayRequest {
  return {
    gatewayIdentity: { tenantId: TENANT, userId: USER },
  } as unknown as AuthenticatedGatewayRequest;
}

let sequence = 0;
function authorization(
  decision: 'ALLOW' | 'BLOCK',
  reasonCode = 'PHONE_ALLOWED',
  decisionId = `decision-${++sequence}`,
): PhoneAuthorization {
  const decidedAt = new Date('2026-12-09T03:00:00.000Z');
  return {
    decisionId,
    decision,
    reasonCode,
    decidedAt,
    expiresAt: new Date(decidedAt.getTime() + 60_000),
    destination: decision === 'ALLOW' ? '+66812345678' : null,
  };
}

function controller(
  options: Options = { entitlements: { module_phone: true } },
  authorize: PhoneAuthorizer['authorize'] = async () => authorization('ALLOW'),
) {
  const calls: unknown[] = [];
  const instance = new PhoneController(database(options), {
    authorize: async (actor, input) => {
      calls.push({ actor, input });
      return authorize(actor, input);
    },
  });
  return { instance, calls };
}

test('normalizePhoneInput keeps digits and a leading plus and refuses internal or odd input', () => {
  assert.equal(normalizePhoneInput(' 081-234 5678 '), '0812345678');
  assert.equal(normalizePhoneInput('+66 (81) 234.5678'), '+66812345678');
  assert.equal(normalizePhoneInput('1001'), null);
  assert.equal(normalizePhoneInput('sip:0812345678@x'), null);
  assert.equal(normalizePhoneInput('08123456789012345678901234567890123'), null);
  assert.equal(normalizePhoneInput(812345678), null);
});

test('internal reason codes become what the user may see', () => {
  assert.equal(phoneBlockReason('COUNTRY_NOT_ALLOWED'), 'DESTINATION_NOT_ALLOWED');
  assert.equal(phoneBlockReason('BLOCKED_NETWORK'), 'DESTINATION_NOT_ALLOWED');
  assert.equal(phoneBlockReason('OUTBOUND_VOICE_NOT_ENABLED'), 'PHONE_NOT_AVAILABLE');
  assert.equal(phoneBlockReason('DNC_GLOBAL'), 'DESTINATION_RESTRICTED');
  assert.equal(phoneBlockReason('OBJECTION_RAISED'), 'DESTINATION_RESTRICTED');
});

test('an allowed number places one call for the canonical number, with the actor from the token', async () => {
  const { instance, calls } = controller(undefined, async () =>
    authorization('ALLOW', 'PHONE_ALLOWED', 'decision-allow'),
  );
  const response = await instance.call(request(), {
    number: '081 234 5678',
    clientRequestId: 'req-00000001',
  });
  assert.equal(response.status, 'dialing');
  const row = rows.find((candidate) => candidate.decisionId === 'decision-allow');
  assert.equal(row?.destination, '+66812345678');
  assert.equal('callId' in response && response.callId, row?.id);
  assert.deepEqual(calls[0], {
    actor: { tenantId: TENANT, userId: USER },
    input: { number: '0812345678', clientRequestId: 'req-00000001' },
  });
  // a resent request gets the same decision from Governance and so the same call
  const again = await instance.call(request(), {
    number: '0812345678',
    clientRequestId: 'req-00000001',
  });
  assert.deepEqual(again, response);
  assert.equal(rows.filter((candidate) => candidate.decisionId === 'decision-allow').length, 1);
});

test('a restricted number says it is restricted and nothing about the customer', async () => {
  const { instance } = controller(undefined, async () => authorization('BLOCK', 'DNC_GLOBAL'));
  const response = await instance.call(request(), {
    number: '0812345678',
    clientRequestId: 'req-00000002',
  });
  assert.deepEqual(response, { status: 'blocked', reason: 'DESTINATION_RESTRICTED' });
});

test('a malformed number is refused before Governance is asked', async () => {
  const { instance, calls } = controller();
  const response = await instance.call(request(), {
    number: '1001',
    clientRequestId: 'req-00000003',
  });
  assert.deepEqual(response, { status: 'blocked', reason: 'INVALID_NUMBER' });
  assert.equal(calls.length, 0);
});

test('a bad request ID is a bad request', async () => {
  const { instance } = controller();
  await assert.rejects(instance.call(request(), { number: '0812345678', clientRequestId: 'x' }), {
    status: 400,
  });
});

test('no module_phone entitlement or an inactive user is forbidden', async () => {
  for (const options of [
    {},
    { entitlements: { module_phone: false } },
    { entitlements: { module_phone: true }, activeUser: false },
  ]) {
    const { instance, calls } = controller(options);
    await assert.rejects(
      instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000004' }),
      { status: 403 },
    );
    assert.equal(calls.length, 0);
  }
});

test('the same request ID with another number is a conflict', async () => {
  const { instance } = controller(undefined, async () => {
    throw new PhoneRequestConflictError();
  });
  await assert.rejects(
    instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000005' }),
    { status: 409 },
  );
});

test('more than the limit per minute is rate limited', async () => {
  const { instance } = controller();
  let now = 0;
  instance.now = () => now;
  instance.rate = { limit: 2, windowMs: 60_000 };
  await instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000006' });
  await instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000007' });
  await assert.rejects(
    instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000008' }),
    { status: 429 },
  );
  now = 60_000;
  await instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000009' });
});

test('a user without a SIP extension cannot place a call', async () => {
  const { instance } = controller({ entitlements: { module_phone: true }, extension: null });
  const response = await instance.call(request(), {
    number: '0812345678',
    clientRequestId: 'req-00000010',
  });
  assert.deepEqual(response, { status: 'blocked', reason: 'PHONE_DEVICE_NOT_AVAILABLE' });
});

test('#1112 step 3: a user who is not an Agent places a call on the Phone line devices', async () => {
  const { instance } = controller({ entitlements: { module_phone: true }, role: 'SUPERVISOR' });
  const response = await instance.call(request(), {
    number: '0812345678',
    clientRequestId: 'req-00000011',
  });
  assert.notDeepEqual(response, { status: 'blocked', reason: 'PHONE_DEVICE_NOT_AVAILABLE' });
});

test('what the user sees of a call', () => {
  const at = new Date('2026-12-10T03:00:00.000Z');
  const row = {
    direction: 'OUTBOUND',
    status: 'DIALING',
    failureReason: null,
    deviceAnsweredAt: null,
    answeredAt: null,
    endedAt: null,
    hangupCause: null,
    endedBy: null,
  };
  assert.equal(phoneCallState({ ...row, status: 'PENDING' }), 'device_ringing');
  assert.equal(phoneCallState(row), 'device_ringing');
  assert.equal(phoneCallState({ ...row, deviceAnsweredAt: at }), 'ringing');
  assert.equal(phoneCallState({ ...row, status: 'ANSWERED', answeredAt: at }), 'active');
  const ended = { ...row, status: 'ENDED', endedAt: at };
  assert.equal(phoneCallState({ ...ended, answeredAt: at, endedBy: 'REMOTE' }), 'completed');
  assert.equal(
    phoneCallState({ ...ended, endedBy: 'USER', hangupCause: 'ORIGINATOR_CANCEL' }),
    'cancelled',
  );
  assert.equal(phoneCallState({ ...ended, endedBy: 'REMOTE', hangupCause: 'USER_BUSY' }), 'busy');
  assert.equal(
    phoneCallState({ ...ended, endedBy: 'REMOTE', hangupCause: 'NO_ANSWER' }),
    'not_answered',
  );
  assert.equal(phoneCallState({ ...ended, endedBy: 'SYSTEM', hangupCause: 'UNKNOWN' }), 'failed');
  assert.equal(
    phoneCallState({ ...row, status: 'FAILED', failureReason: 'CANCELLED' }),
    'cancelled',
  );
  assert.equal(
    phoneCallState({ ...row, status: 'FAILED', failureReason: 'ORIGINATE_NO_ANSWER' }),
    'failed',
  );
});

test('what the user sees of a call to their Phone number', () => {
  const at = new Date('2026-12-10T03:00:00.000Z');
  const row = {
    direction: 'INBOUND',
    status: 'DIALING',
    failureReason: null,
    deviceAnsweredAt: null,
    answeredAt: null,
    endedAt: null,
    hangupCause: null,
    endedBy: null,
  };
  assert.equal(phoneCallState(row), 'incoming');
  assert.equal(phoneCallState({ ...row, deviceAnsweredAt: at }), 'active');
  assert.equal(phoneCallState({ ...row, status: 'ANSWERED', answeredAt: at }), 'active');
  const ended = { ...row, status: 'ENDED', endedAt: at };
  assert.equal(phoneCallState({ ...ended, answeredAt: at, endedBy: 'USER' }), 'completed');
  assert.equal(
    phoneCallState({ ...ended, endedBy: 'USER', hangupCause: 'NO_USER_RESPONSE' }),
    'declined',
  );
  assert.equal(
    phoneCallState({ ...ended, endedBy: 'REMOTE', hangupCause: 'NORMAL_CLEARING' }),
    'missed',
  );
  assert.equal(phoneCallState({ ...ended, endedBy: 'SYSTEM', hangupCause: 'NO_ANSWER' }), 'missed');
  // not rung at all: busy with customer work, no device
  assert.equal(phoneCallState({ ...row, status: 'FAILED', failureReason: 'BUSY' }), 'missed');
});

test('customer work has the voice first: a ready Agent cannot dial', async () => {
  const { instance } = controller({
    entitlements: { module_phone: true },
    agentState: 'AVAILABLE',
  });
  const response = await instance.call(request(), {
    number: '0812345678',
    clientRequestId: 'req-00000031',
  });
  assert.deepEqual(response, { status: 'blocked', reason: 'PHONE_BUSY' });
});
