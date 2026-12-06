/**
 * #1129: the Dialer reads the tenant's outside dialing with the app role, in the tenant's own transaction
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
import { numberDialability, readExternalDialing } from './agent-callbacks.js';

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

const created: string[] = [];

test.after(async () => {
  // the audit trigger fires on insert/update only, so the rows can simply be deleted
  await owner.tenantOutboundVoiceSettingAuditEvent.deleteMany({
    where: { tenantId: { in: created } },
  });
  await owner.tenantOutboundVoiceSettings.deleteMany({ where: { tenantId: { in: created } } });
  await owner.tenant.deleteMany({ where: { id: { in: created } } });
  await Promise.all([owner.$disconnect(), application.$disconnect()]);
});

async function tenant(settings?: {
  enabled: boolean;
  callerId: string | null;
  countries: string[];
}) {
  const id = randomUUID();
  const slug = `ext-${id.slice(0, 8)}`;
  await owner.tenant.create({ data: { id, name: slug, slug, sipDomain: `${slug}.test` } });
  created.push(id);
  if (settings)
    await withTenantDatabaseTransaction(owner, id, (tx) =>
      tx.tenantOutboundVoiceSettings.create({
        data: {
          tenantId: id,
          enabled: settings.enabled,
          callerId: settings.callerId,
          allowedCountryCodes: settings.countries,
          updatedBySubject: 'ops@test',
          reason: 'test',
        },
      }),
    );
  return id;
}

const read = (tenantId: string, deployment = true) =>
  withTenantDatabaseTransaction(application, tenantId, (tx) =>
    readExternalDialing(tx, tenantId, deployment),
  );

test('outside numbers follow the tenant row the operator set', async () => {
  const on = await tenant({ enabled: true, callerId: '021000011', countries: ['66', '65'] });
  const off = await tenant({ enabled: false, callerId: '021000012', countries: ['66'] });
  const never = await tenant();

  const allowed = await read(on);
  assert.deepEqual(allowed.tenant?.allowedCountryCodes, ['66', '65']);
  assert.deepEqual(numberDialability('0812345678', allowed), { number: '0812345678' });
  assert.deepEqual(numberDialability('+6512345678', allowed), { number: '+6512345678' });
  assert.deepEqual(numberDialability('+14155550123', allowed), { reason: 'NUMBER_NOT_ALLOWED' });

  for (const id of [off, never])
    assert.deepEqual(numberDialability('0812345678', await read(id)), {
      reason: 'EXTERNAL_DIALING_DISABLED',
    });
  // the deployment switch wins over any tenant row
  assert.deepEqual(numberDialability('0812345678', await read(on, false)), {
    reason: 'NUMBER_NOT_DIALABLE',
  });
});
