/**
 * #1129: outside-number dialing per tenant with the real `dcontact_platform` (writer) and `dcontact_app` (reader)
 * roles, both NOBYPASSRLS
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { PlatformProvisioningError } from '@d-contact/shared';
import {
  tenantOutboundVoiceInput,
  TenantOutboundVoiceSettingsService,
} from './tenant-outbound-voice.js';

const PLATFORM_DATABASE_URL =
  process.env.PLATFORM_DATABASE_URL ??
  'postgresql://dcontact_platform:dcontact_platform@localhost:5433/dcontact?schema=public';
const APPLICATION_DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public';

const code = (expected: string) => (error: unknown) =>
  error instanceof PlatformProvisioningError && error.code === expected;

test('a platform operator sets outside dialing per tenant with revisions and audit; the app only reads its own row', async (t) => {
  const owner = new PrismaClient();
  const platform = new PrismaClient({ datasources: { db: { url: PLATFORM_DATABASE_URL } } });
  const app = new PrismaClient({ datasources: { db: { url: APPLICATION_DATABASE_URL } } });
  const tenants = [randomUUID(), randomUUID()];
  // A is working; B is still being provisioned (a placeholder slug and SIP domain, as the saga creates them)
  for (const [index, id] of tenants.entries()) {
    const slug = index === 0 ? `ob1129-${id.slice(0, 8)}` : `~pv-ob1129-${id.slice(0, 8)}`;
    await owner.tenant.create({
      data: {
        id,
        name: slug,
        slug,
        sipDomain: index === 0 ? `${slug}.test` : slug,
        lifecycleStatus: index === 0 ? 'ACTIVE' : 'PROVISIONING',
      },
    });
  }
  t.after(async () => {
    // the audit trigger fires on insert/update only, so the rows can simply be deleted
    await owner.tenantOutboundVoiceSettingAuditEvent.deleteMany({
      where: { tenantId: { in: tenants } },
    });
    await owner.tenantOutboundVoiceSettings.deleteMany({ where: { tenantId: { in: tenants } } });
    await owner.tenant.deleteMany({ where: { id: { in: tenants } } });
    await Promise.all([owner.$disconnect(), platform.$disconnect(), app.$disconnect()]);
  });
  const [tenantA, tenantB] = tenants as [string, string];
  const service = new TenantOutboundVoiceSettingsService(platform);

  const empty = await service.read(tenantA);
  assert.equal(empty.revision, 0);
  assert.equal(empty.enabled, false);
  assert.deepEqual(empty.allowedCountryCodes, ['66']);
  assert.equal(empty.history.length, 0);
  assert.match(empty.sipDomain, /^ob1129-/);

  const first = await service.update(
    tenantA,
    tenantOutboundVoiceInput({
      enabled: true,
      callerId: '02-100-0011',
      allowedCountryCodes: ['66', ' 65 ', '66'],
      reason: 'sim carrier trial',
      expectedRevision: 0,
    }),
    'ops@test',
  );
  assert.equal(first.revision, 1);
  assert.equal(first.callerId, '021000011');
  assert.deepEqual(first.allowedCountryCodes, ['66', '65']);
  assert.equal(first.updatedBy, 'ops@test');

  // a stale form (the revision the operator saw is old) is refused, as is a second first save
  const off = { enabled: false, callerId: null, allowedCountryCodes: ['66'], reason: 'pause' };
  await assert.rejects(
    service.update(tenantA, { ...off, expectedRevision: 0 }, 'ops@test'),
    code('REVISION_CONFLICT'),
  );
  await assert.rejects(
    service.update(tenantA, { ...off, expectedRevision: 7 }, 'ops@test'),
    code('REVISION_CONFLICT'),
  );
  const second = await service.update(tenantA, { ...off, expectedRevision: 1 }, 'ops2@test');
  assert.equal(second.revision, 2);
  assert.equal(second.enabled, false);
  assert.deepEqual(
    second.history.map((entry) => [entry.revision, entry.enabled, entry.actorSubject]),
    [
      [2, false, 'ops2@test'],
      [1, true, 'ops@test'],
    ],
  );
  await assert.rejects(service.read(randomUUID()), code('NOT_FOUND'));
  // a tenant that is not working is not changed
  await assert.rejects(
    service.update(tenantB, { ...off, expectedRevision: 0 }, 'ops@test'),
    code('INVALID_STATE_TRANSITION'),
  );
  await assert.rejects(service.read('not-a-uuid'), code('NOT_FOUND'));

  // the database keeps the rules even for a writer that skips the service
  await assert.rejects(
    withTenantDatabaseTransaction(platform, tenantB, (tx) =>
      tx.tenantOutboundVoiceSettings.create({
        data: { tenantId: tenantB, enabled: true, updatedBySubject: 'x', reason: 'no caller' },
      }),
    ),
  );
  await assert.rejects(
    withTenantDatabaseTransaction(platform, tenantB, (tx) =>
      tx.tenantOutboundVoiceSettings.create({
        data: { tenantId: tenantB, revision: 5, updatedBySubject: 'x', reason: 'skip revision' },
      }),
    ),
    /OUTBOUND_VOICE_REVISION_SKIPPED/,
  );

  // the app reads its own row only, never writes it and never sees the audit
  const own = await withTenantDatabaseTransaction(app, tenantA, (tx) =>
    tx.tenantOutboundVoiceSettings.findMany(),
  );
  assert.deepEqual(
    own.map((row) => row.tenantId),
    [tenantA],
  );
  const other = await withTenantDatabaseTransaction(app, tenantB, (tx) =>
    tx.tenantOutboundVoiceSettings.findMany(),
  );
  assert.equal(other.length, 0);
  await assert.rejects(
    withTenantDatabaseTransaction(app, tenantA, (tx) =>
      tx.tenantOutboundVoiceSettings.updateMany({ data: { enabled: true } }),
    ),
    /permission denied/,
  );
  await assert.rejects(
    withTenantDatabaseTransaction(app, tenantA, (tx) =>
      tx.tenantOutboundVoiceSettingAuditEvent.findMany(),
    ),
    /permission denied/,
  );
});

test('the operator input is checked before anything is written', () => {
  const valid = {
    enabled: true,
    callerId: '021000011',
    allowedCountryCodes: ['66'],
    reason: 'trial',
    expectedRevision: 0,
  };
  const fields = (body: Record<string, unknown>) => {
    try {
      tenantOutboundVoiceInput(body);
      return {};
    } catch (error) {
      return (error as PlatformProvisioningError).fieldErrors ?? {};
    }
  };
  assert.deepEqual(fields(valid), {});
  assert.deepEqual(fields({ ...valid, callerId: null }), { callerId: 'REQUIRED' });
  assert.deepEqual(fields({ ...valid, enabled: false, callerId: null }), {});
  assert.deepEqual(fields({ ...valid, callerId: '1234' }), { callerId: 'INVALID' });
  assert.deepEqual(fields({ ...valid, allowedCountryCodes: [] }), {
    allowedCountryCodes: 'INVALID',
  });
  assert.deepEqual(fields({ ...valid, allowedCountryCodes: ['882'] }), {
    allowedCountryCodes: 'INVALID',
  });
  assert.deepEqual(fields({ ...valid, reason: ' ' }), { reason: 'REQUIRED' });
  assert.deepEqual(fields({ ...valid, expectedRevision: -1 }), { expectedRevision: 'REQUIRED' });
  assert.deepEqual(fields({ ...valid, enabled: 'yes' }), { enabled: 'REQUIRED' });
});
