/**
 * D1.13 (#452): turn `ui.shell.v2` on/off with the real `dcontact_platform` role (NOBYPASSRLS)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { setTenantUiFlag, TenantUiFlagError } from './tenant-ui-flags.js';

const PLATFORM_DATABASE_URL =
  process.env.PLATFORM_DATABASE_URL ??
  'postgresql://dcontact_platform:dcontact_platform@localhost:5433/dcontact?schema=public';

test('a platform operator turns ui.shell.v2 on/off with audit and must confirm gate #77 before turning it on', async (t) => {
  const owner = new PrismaClient();
  const platform = new PrismaClient({ datasources: { db: { url: PLATFORM_DATABASE_URL } } });
  const tenantId = randomUUID();
  const slug = `d1-13-flag-${tenantId.slice(0, 8)}`;
  await owner.tenant.create({
    data: { id: tenantId, name: slug, slug, sipDomain: `${slug}.test` },
  });
  t.after(async () => {
    await owner.tenantUiFlagAuditEvent.deleteMany({ where: { tenantId } });
    await owner.tenantUiFlag.deleteMany({ where: { tenantId } });
    await owner.tenant.deleteMany({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), platform.$disconnect()]);
  });

  const base = {
    tenantSlug: slug,
    flagKey: 'ui.shell.v2',
    reason: 'D1 UAT',
    actor: 'ops@test',
  };
  const code = (error: unknown) => (error as TenantUiFlagError).code;

  await assert.rejects(
    setTenantUiFlag(platform, { ...base, enabled: true }),
    (error) => code(error) === 'VOICE_PILOT_ACK_REQUIRED',
  );
  await assert.rejects(
    setTenantUiFlag(platform, {
      ...base,
      enabled: true,
      voicePilotAcknowledged: true,
      reason: ' ',
    }),
    (error) => code(error) === 'REASON_REQUIRED',
  );
  await assert.rejects(
    setTenantUiFlag(platform, {
      ...base,
      enabled: true,
      voicePilotAcknowledged: true,
      flagKey: 'x',
    }),
    (error) => code(error) === 'UNKNOWN_FLAG',
  );
  await assert.rejects(
    setTenantUiFlag(platform, { ...base, tenantSlug: 'no-such-tenant', enabled: false }),
    (error) => code(error) === 'TENANT_NOT_FOUND',
  );

  assert.deepEqual(
    await setTenantUiFlag(platform, { ...base, enabled: true, voicePilotAcknowledged: true }),
    { tenantId, flagKey: 'ui.shell.v2', enabled: true, previous: false },
  );
  // can be turned off immediately without an ack — it is the rollback path
  assert.deepEqual(
    await setTenantUiFlag(platform, { ...base, enabled: false, reason: 'rollback' }),
    { tenantId, flagKey: 'ui.shell.v2', enabled: false, previous: true },
  );

  // #1158: ui.shell.v3 passes the DB check constraint and is audited like v2
  assert.deepEqual(
    await setTenantUiFlag(platform, {
      ...base,
      flagKey: 'ui.shell.v3',
      enabled: true,
      voicePilotAcknowledged: true,
      reason: 'U2 trial',
    }),
    { tenantId, flagKey: 'ui.shell.v3', enabled: true, previous: false },
  );

  const audit = await owner.tenantUiFlagAuditEvent.findMany({
    where: { tenantId, flagKey: 'ui.shell.v2' },
    orderBy: { createdAt: 'asc' },
    select: { enabled: true, reason: true, actor: true },
  });
  assert.deepEqual(audit, [
    { enabled: true, reason: 'D1 UAT', actor: 'ops@test' },
    { enabled: false, reason: 'rollback', actor: 'ops@test' },
  ]);
});

test('#583: workSession.lease.enforced is no longer a settable flag (the lease is enforced for every tenant)', async () => {
  const platform = new PrismaClient({ datasources: { db: { url: PLATFORM_DATABASE_URL } } });
  try {
    await assert.rejects(
      setTenantUiFlag(platform, {
        tenantSlug: 'any',
        flagKey: 'workSession.lease.enforced',
        enabled: true,
        reason: 'should not be settable',
        actor: 'ops@test',
        voicePilotAcknowledged: true,
      }),
      (error) => (error as TenantUiFlagError).code === 'UNKNOWN_FLAG',
    );
  } finally {
    await platform.$disconnect();
  }
});
