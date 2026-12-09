import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '@d-contact/db';
import { PhoneRequestConflictError, type PhoneAuthorization } from '@d-contact/contact-governance';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import {
  PhoneController,
  normalizePhoneInput,
  phoneBlockReason,
  type PhoneAuthorizer,
} from './phone-api.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000002';

function database(options: { entitlements?: unknown; activeUser?: boolean }): PrismaClient {
  const transaction = {
    $executeRawUnsafe: async () => 0,
    tenantPlanBinding: {
      findUnique: async () =>
        options.entitlements === undefined ? null : { entitlements: options.entitlements },
    },
    user: { findFirst: async () => (options.activeUser === false ? null : { id: USER }) },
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

function authorization(
  decision: 'ALLOW' | 'BLOCK',
  reasonCode = 'PHONE_ALLOWED',
): PhoneAuthorization {
  const decidedAt = new Date('2026-12-09T03:00:00.000Z');
  return {
    decisionId: 'decision-1',
    decision,
    reasonCode,
    decidedAt,
    expiresAt: new Date(decidedAt.getTime() + 60_000),
  };
}

function controller(
  options: { entitlements?: unknown; activeUser?: boolean } = {
    entitlements: { module_phone: true },
  },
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

test('an allowed number returns the decision with the actor from the token', async () => {
  const { instance, calls } = controller();
  const response = await instance.call(request(), {
    number: '081 234 5678',
    clientRequestId: 'req-00000001',
  });
  assert.deepEqual(response, {
    status: 'authorized',
    decisionId: 'decision-1',
    expiresAt: '2026-12-09T03:01:00.000Z',
  });
  assert.deepEqual(calls, [
    {
      actor: { tenantId: TENANT, userId: USER },
      input: { number: '0812345678', clientRequestId: 'req-00000001' },
    },
  ]);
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
      {
        status: 403,
      },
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
    {
      status: 409,
    },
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
    {
      status: 429,
    },
  );
  now = 60_000;
  await instance.call(request(), { number: '0812345678', clientRequestId: 'req-00000009' });
});
