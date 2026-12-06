/**
 * #1111 UAT only: give one seeded tenant the internal chat entitlement so it can be tried on Solo.
 *
 * Tenants seeded for UAT were never provisioned, so they have no tenant_plan_bindings row and every
 * module check reads "off". This writes one binding (plan enterprise v1, module_collab and attachments on)
 * for a tenant that has none. It never replaces an existing binding, which belongs to provisioning.
 *
 *   node packages/db/prisma/uat-internal-chat-entitlement.mjs <tenant-id>
 *
 * Runs with DATABASE_URL (the owner); refuses unless DCONTACT_UAT=solo is set, so it is not run by mistake.
 */
import { createHash, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const tenantId = process.argv[2];
if (process.env.DCONTACT_UAT !== 'solo') throw new Error('set DCONTACT_UAT=solo: UAT only');
if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(tenantId ?? ''))
  throw new Error('usage: uat-internal-chat-entitlement.mjs <tenant-id>');

/** same shape as planSnapshotDigest in platform-control: sha256 of canonical JSON (sorted keys) */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

const planCode = 'enterprise';
const planVersion = 1;
const entitlements = { module_collab: true, module_collab_attachments: true };
const snapshotDigest = createHash('sha256')
  .update(canonical({ planCode, version: planVersion, entitlements }))
  .digest('hex');

const database = new PrismaClient();
try {
  const [tenant] = await database.$queryRaw`
    SELECT t.slug, b.tenant_id IS NOT NULL AS bound
    FROM tenants t LEFT JOIN tenant_plan_bindings b ON b.tenant_id = t.id
    WHERE t.id = ${tenantId}::uuid`;
  if (!tenant) throw new Error('tenant not found');
  if (tenant.bound) {
    console.log(`tenant ${tenant.slug} already has a plan binding; left as it is`);
  } else {
    await database.$executeRaw`
      INSERT INTO tenant_plan_bindings
        (tenant_id, plan_code, plan_version, snapshot_digest, entitlements, provisioning_request_id)
      VALUES (${tenantId}::uuid, ${planCode}, ${planVersion}, ${snapshotDigest},
              ${JSON.stringify(entitlements)}::jsonb, ${randomUUID()}::uuid)`;
    console.log(`tenant ${tenant.slug}: internal chat and attachments on`);
  }
} finally {
  await database.$disconnect();
}
