import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import {
  PHONE_DECISION_TTL_MS,
  PhoneNumberAuthorizationService,
  PhoneRequestConflictError,
} from './phone-number-authorization.js';

const KEY = 'phone-number-hash-key-for-integration-tests';

async function fixture(
  t: TestContext,
  settings: { enabled: boolean; countries?: string[] } | null,
) {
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
  const tenantId = randomUUID();
  t.after(async () => {
    await owner.cgDecisionLog.deleteMany({ where: { tenantId } });
    await owner.cgRestriction.deleteMany({ where: { tenantId } });
    await owner.c360ContactPoint.deleteMany({ where: { tenantId } });
    await owner.contactIdentity.deleteMany({ where: { tenantId } });
    await owner.$executeRaw`DELETE FROM c360_profile_commands WHERE tenant_id = ${tenantId}::uuid`;
    await owner.contact.deleteMany({ where: { tenantId } });
    await owner.$executeRaw`DELETE FROM tenant_outbound_voice_setting_audit_events WHERE tenant_id = ${tenantId}::uuid`;
    await owner.$executeRaw`DELETE FROM tenant_outbound_voice_settings WHERE tenant_id = ${tenantId}::uuid`;
    await owner.tenant.deleteMany({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  await owner.tenant.create({
    data: {
      id: tenantId,
      name: `Phone ${tenantId}`,
      slug: `phone-${tenantId}`,
      sipDomain: `${tenantId}.phone.test`,
    },
  });
  if (settings) {
    await owner.$executeRaw`
      INSERT INTO tenant_outbound_voice_settings
        (tenant_id, enabled, caller_id, allowed_country_codes, updated_by_subject, reason)
      VALUES (${tenantId}::uuid, ${settings.enabled}, '021000011', ${settings.countries ?? ['66']}::text[],
              'test', 'integration fixture')`;
  }
  let clock = new Date('2026-12-09T03:00:00.000Z');
  const service = new PhoneNumberAuthorizationService(application, {
    numberHashKey: KEY,
    now: () => clock,
  });
  const actor = { tenantId, userId: 'user-a' };
  return {
    owner,
    tenantId,
    service,
    actor,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    async customer(identityValue: string | null, pointValue: string | null) {
      const contactId = randomUUID();
      await owner.contact.create({ data: { id: contactId, tenantId, displayName: 'Customer' } });
      let identityId: string | null = null;
      if (identityValue) {
        identityId = randomUUID();
        await owner.contactIdentity.create({
          data: { id: identityId, tenantId, contactId, type: 'PHONE', value: identityValue },
        });
      }
      if (pointValue) {
        const commandId = randomUUID();
        // a tombstone command needs no user or payload; it satisfies the contact point's command reference
        await owner.$executeRaw`
          INSERT INTO c360_profile_commands (tenant_id, actor_identity_key, command_id, is_tombstone)
          VALUES (${tenantId}::uuid, 'test', ${commandId}::uuid, true)`;
        await owner.c360ContactPoint.create({
          data: {
            id: randomUUID(),
            tenantId,
            contactId,
            kind: 'PHONE',
            rawValue: pointValue,
            normalizedValue: pointValue,
            normalizationVersion: 'c360-phone-v1+test',
            state: 'ACTIVE',
            sourceKind: 'PROFILE_COMMAND',
            createdActorIdentityKey: 'test',
            createdCommandId: commandId,
          },
        });
      }
      return { contactId, identityId };
    },
    async restrict(
      target: { contactId?: string; identityId?: string },
      type: 'DNC' | 'CONSENT_REVOKED',
      purpose: string | null = null,
    ) {
      await owner.cgRestriction.create({
        data: {
          tenantId,
          contactId: target.contactId ?? null,
          identityId: target.identityId ?? null,
          type,
          purpose,
          scope: 'CONTACT',
          reasonCode: `${type}_TEST`,
          source: 'TEST',
          createdBy: 'test',
          startsAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
    },
  };
}

test('a number that is nobody in the tenant is allowed and the raw number is not stored', async (t) => {
  const f = await fixture(t, { enabled: true });
  const result = await f.service.authorize(f.actor, {
    number: '0812345678',
    clientRequestId: 'req-00000001',
  });
  assert.equal(result.decision, 'ALLOW');
  const row = await f.owner.cgDecisionLog.findUniqueOrThrow({ where: { id: result.decisionId } });
  assert.equal(row.purpose, 'PHONE_DIRECT');
  assert.equal(row.contactId, null);
  assert.doesNotMatch(JSON.stringify(row), /812345678/);
  assert.equal(await f.service.verify(f.actor, result.decisionId, '+66812345678'), 'VALID');
});

test('DNC on the contact blocks, whether the number is typed national or E.164 and whatever the purpose', async (t) => {
  const f = await fixture(t, { enabled: true });
  const legacy = await f.customer('0812345678', null);
  await f.restrict({ contactId: legacy.contactId }, 'DNC', 'MARKETING');
  const modern = await f.customer(null, '+66899999999');
  await f.restrict({ contactId: modern.contactId }, 'DNC');

  const typedE164 = await f.service.authorize(f.actor, {
    number: '+66812345678',
    clientRequestId: 'req-00000002',
  });
  assert.deepEqual([typedE164.decision, typedE164.reasonCode], ['BLOCK', 'DNC_TEST']);
  const typedNational = await f.service.authorize(f.actor, {
    number: '0899999999',
    clientRequestId: 'req-00000003',
  });
  assert.deepEqual([typedNational.decision, typedNational.reasonCode], ['BLOCK', 'DNC_TEST']);
  assert.equal(
    await f.service.verify(f.actor, typedNational.decisionId, '0899999999'),
    'NOT_ALLOWED',
  );
});

test('an identity-level DNC blocks and a revoked consent does not', async (t) => {
  const f = await fixture(t, { enabled: true });
  const dnc = await f.customer('+66811111111', null);
  await f.restrict({ identityId: dnc.identityId! }, 'DNC');
  const revoked = await f.customer('+66822222222', null);
  await f.restrict({ contactId: revoked.contactId }, 'CONSENT_REVOKED');

  assert.equal(
    (await f.service.authorize(f.actor, { number: '0811111111', clientRequestId: 'req-00000004' }))
      .decision,
    'BLOCK',
  );
  assert.equal(
    (await f.service.authorize(f.actor, { number: '0822222222', clientRequestId: 'req-00000005' }))
      .decision,
    'ALLOW',
  );
});

test('a tenant without outbound voice, or a country it does not allow, is blocked', async (t) => {
  const off = await fixture(t, null);
  const none = await off.service.authorize(off.actor, {
    number: '0812345678',
    clientRequestId: 'req-00000006',
  });
  assert.deepEqual([none.decision, none.reasonCode], ['BLOCK', 'OUTBOUND_VOICE_NOT_ENABLED']);

  const on = await fixture(t, { enabled: true, countries: ['66'] });
  const foreign = await on.service.authorize(on.actor, {
    number: '+6591234567',
    clientRequestId: 'req-00000007',
  });
  assert.deepEqual([foreign.decision, foreign.reasonCode], ['BLOCK', 'COUNTRY_NOT_ALLOWED']);
  const satellite = await on.service.authorize(on.actor, {
    number: '+881612345678',
    clientRequestId: 'req-00000008',
  });
  assert.deepEqual([satellite.decision, satellite.reasonCode], ['BLOCK', 'BLOCKED_NETWORK']);
});

test('a resent request gets the same decision; another number under the same request ID conflicts', async (t) => {
  const f = await fixture(t, { enabled: true });
  const first = await f.service.authorize(f.actor, {
    number: '0812345678',
    clientRequestId: 'req-00000009',
  });
  const again = await f.service.authorize(f.actor, {
    number: '+66812345678',
    clientRequestId: 'req-00000009',
  });
  assert.equal(again.decisionId, first.decisionId);
  await assert.rejects(
    f.service.authorize(f.actor, { number: '0899999999', clientRequestId: 'req-00000009' }),
    PhoneRequestConflictError,
  );
  // another user may use the same request ID
  const other = await f.service.authorize(
    { ...f.actor, userId: 'user-b' },
    { number: '0812345678', clientRequestId: 'req-00000009' },
  );
  assert.notEqual(other.decisionId, first.decisionId);
});

test('verify refuses an expired decision, another number and another tenant', async (t) => {
  const f = await fixture(t, { enabled: true });
  const g = await fixture(t, { enabled: true });
  const result = await f.service.authorize(f.actor, {
    number: '0812345678',
    clientRequestId: 'req-00000010',
  });
  assert.equal(await f.service.verify(f.actor, result.decisionId, '0899999999'), 'NUMBER_MISMATCH');
  assert.equal(await g.service.verify(g.actor, result.decisionId, '0812345678'), 'NOT_FOUND');
  f.advance(PHONE_DECISION_TTL_MS + 1);
  assert.equal(await f.service.verify(f.actor, result.decisionId, '0812345678'), 'EXPIRED');
});

test('a trunk zero or separators in E.164 still find the DNC customer', async (t) => {
  const f = await fixture(t, { enabled: true });
  const customer = await f.customer(null, '+66812345678');
  await f.restrict({ contactId: customer.contactId }, 'DNC');
  for (const [index, number] of ['+660812345678', '+66812345678', '0812345678'].entries()) {
    const result = await f.service.authorize(f.actor, {
      number,
      clientRequestId: `req-trunk-0${index}`,
    });
    assert.deepEqual([result.decision, result.reasonCode], ['BLOCK', 'DNC_TEST'], number);
  }
});

test('a tenant-wide hard restriction stops every Phone call', async (t) => {
  const f = await fixture(t, { enabled: true });
  await f.restrict({}, 'DNC');
  const result = await f.service.authorize(f.actor, {
    number: '0812345678',
    clientRequestId: 'req-00000011',
  });
  assert.deepEqual([result.decision, result.reasonCode], ['BLOCK', 'DNC_TEST']);
});

test('a number libphonenumber does not accept is invalid', async (t) => {
  const f = await fixture(t, { enabled: true });
  const result = await f.service.authorize(f.actor, {
    number: '0000000000',
    clientRequestId: 'req-00000012',
  });
  assert.deepEqual([result.decision, result.reasonCode], ['BLOCK', 'INVALID_NUMBER']);
});

test('verify refuses a decision made by another user, and accepts another spelling of the number', async (t) => {
  const f = await fixture(t, { enabled: true });
  const result = await f.service.authorize(f.actor, {
    number: '0812345678',
    clientRequestId: 'req-00000013',
  });
  assert.equal(await f.service.verify(f.actor, result.decisionId, '+660812345678'), 'VALID');
  assert.equal(
    await f.service.verify({ ...f.actor, userId: 'user-b' }, result.decisionId, '0812345678'),
    'NOT_FOUND',
  );
});
