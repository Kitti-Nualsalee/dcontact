/**
 * #1194: trunks, numbers and tenant ceilings on a real voice edge database (schema.sql + grant-platform.sql) with
 * role `voice_edge_platform`, and tenants read with role `dcontact_platform`
 *
 * VOICE_EDGE_DATABASE_URL = the platform role on a voice edge database built from infra/voice-edge
 * VOICE_EDGE_OWNER_DATABASE_URL = the owner of that database (cleanup only)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { PlatformProvisioningError } from '@d-contact/shared';
import {
  VoiceEdgeAdminService,
  voiceEdgeNumberInput,
  voiceEdgeRemoval,
  voiceEdgeTenantInput,
  voiceEdgeTrunkInput,
} from './voice-edge-admin.js';

const PLATFORM_DATABASE_URL =
  process.env.PLATFORM_DATABASE_URL ??
  'postgresql://dcontact_platform:dcontact_platform@localhost:5433/dcontact?schema=public';
const VOICE_EDGE_DATABASE_URL =
  process.env.VOICE_EDGE_DATABASE_URL ??
  'postgresql://voice_edge_platform:voice_edge_platform@localhost:5433/dcontact_voice_edge';
const VOICE_EDGE_OWNER_DATABASE_URL =
  process.env.VOICE_EDGE_OWNER_DATABASE_URL ??
  'postgresql://dcontact:dcontact@localhost:5433/dcontact_voice_edge';

const code = (expected: string, field?: string, value?: string) => (error: unknown) =>
  error instanceof PlatformProvisioningError &&
  error.code === expected &&
  (field === undefined || error.fieldErrors?.[field] === value);

test('an operator manages trunks, numbers and tenant ceilings with revisions, guards and audit', async (t) => {
  const owner = new PrismaClient();
  const platform = new PrismaClient({ datasources: { db: { url: PLATFORM_DATABASE_URL } } });
  const edge = new PrismaClient({ datasources: { db: { url: VOICE_EDGE_DATABASE_URL } } });
  const edgeOwner = new PrismaClient({
    datasources: { db: { url: VOICE_EDGE_OWNER_DATABASE_URL } },
  });
  const run = randomUUID().slice(0, 8);
  const tenantIds = [randomUUID(), randomUUID()] as const;
  const domains = tenantIds.map((_, index) => `ve${index}-${run}.sip.test`);
  for (const [index, id] of tenantIds.entries()) {
    await owner.tenant.create({
      data: {
        id,
        name: `ve1194-${index}-${run}`,
        slug: `ve1194-${index}-${run}`,
        sipDomain: domains[index]!,
        lifecycleStatus: 'ACTIVE',
      },
    });
  }
  const trunkA = `prov-a-${run}`;
  const trunkB = `prov-b-${run}`;
  const shared = `shared-${run}`;
  const octet = (parseInt(run.slice(0, 2), 16) % 200) + 20;
  t.after(async () => {
    await edgeOwner.$executeRawUnsafe(
      `DELETE FROM number WHERE tenant_domain = ANY($1::text[])`,
      domains,
    );
    await edgeOwner.$executeRawUnsafe(`DELETE FROM trunk WHERE id = ANY($1::text[])`, [
      trunkA,
      trunkB,
      shared,
    ]);
    await edgeOwner.$executeRawUnsafe(
      `DELETE FROM tenant_edge WHERE tenant_domain = ANY($1::text[])`,
      domains,
    );
    await owner.tenant.deleteMany({ where: { id: { in: [...tenantIds] } } });
    await Promise.all([
      owner.$disconnect(),
      platform.$disconnect(),
      edge.$disconnect(),
      edgeOwner.$disconnect(),
    ]);
  });
  const [tenantA, tenantB] = tenantIds;
  const service = new VoiceEdgeAdminService(edge, platform);
  const actor = `operator-${run}`;

  const start = await service.overview();
  assert.ok(start.availableTenants.some((row) => row.tenantId === tenantA));

  // a tenant must be on the edge before it gets a trunk or a number
  await assert.rejects(
    service.createTrunk(
      trunkA,
      voiceEdgeTrunkInput({
        name: 'A main',
        provider: 'Carrier A',
        tenantId: tenantA,
        sourceIp: `10.94.${octet}.1`,
        host: `10.94.${octet}.1`,
        port: 5060,
        transport: 'udp',
        enabled: true,
        reason: 'new carrier',
      }),
      actor,
    ),
    code('VALIDATION_FAILED', 'tenantId', 'NOT_ON_EDGE'),
  );

  for (const id of tenantIds)
    await service.setTenant(
      id,
      voiceEdgeTenantInput({
        maxChannels: 10,
        enabled: true,
        reason: 'onboard',
        expectedRevision: 0,
      }),
      actor,
    );
  // a second "first save" of the same tenant is a conflict, not a silent overwrite
  await assert.rejects(
    service.setTenant(
      tenantA,
      voiceEdgeTenantInput({
        maxChannels: 3,
        enabled: true,
        reason: 'onboard',
        expectedRevision: 0,
      }),
      actor,
    ),
    code('REVISION_CONFLICT'),
  );

  const trunk = (id: string, tenantId: string | null, last: number, extra = {}) =>
    voiceEdgeTrunkInput({
      name: `trunk ${id}`,
      provider: 'Carrier A',
      tenantId,
      sourceIp: `10.94.${octet}.${last}`,
      host: `sip-${last}.carrier.test`,
      port: 5060,
      transport: 'udp',
      enabled: true,
      reason: 'new carrier',
      ...extra,
    });
  await service.createTrunk(trunkA, trunk(trunkA, tenantA, 1), actor);
  await service.createTrunk(trunkB, trunk(trunkB, tenantB, 2), actor);
  await service.createTrunk(shared, trunk(shared, null, 3, { provider: 'Platform pool' }), actor);
  await assert.rejects(
    service.createTrunk(`dup-${run}`, trunk('dup', tenantA, 1), actor),
    code('VALIDATION_FAILED', 'sourceIp', 'TAKEN'),
  );
  await assert.rejects(
    service.createTrunk(trunkA, trunk(trunkA, tenantA, 9), actor),
    code('VALIDATION_FAILED', 'id', 'TAKEN'),
  );

  const number = (e164: string, tenantId: string, trunkId: string, routeTo = '2000') =>
    service.createNumber(
      e164,
      voiceEdgeNumberInput({ tenantId, trunkId, routeTo, enabled: true, reason: 'new DID' }),
      actor,
    );
  const didA = `0294${run.replace(/[^0-9]/g, '0').slice(0, 5)}1`;
  const didShared = `0294${run.replace(/[^0-9]/g, '0').slice(0, 5)}2`;
  await number(didA, tenantA, trunkA);
  await number(didShared, tenantB, shared, '3100');
  // a number on tenant A's trunk can never belong to tenant B (the database trigger)
  await assert.rejects(
    number(`0294${run.replace(/[^0-9]/g, '0').slice(0, 5)}3`, tenantB, trunkA),
    code('VALIDATION_FAILED', 'trunkId', 'OTHER_TENANT_TRUNK'),
  );
  await assert.rejects(number(didA, tenantA, trunkA), code('VALIDATION_FAILED', 'e164', 'TAKEN'));
  assert.throws(
    () =>
      voiceEdgeNumberInput({
        tenantId: tenantA,
        trunkId: trunkA,
        routeTo: '1999',
        enabled: true,
        reason: 'x y z',
      }),
    code('VALIDATION_FAILED', 'routeTo', 'INVALID'),
  );

  // giving the shared trunk to tenant A is refused while it carries a number of tenant B
  const sharedRow = (await service.overview()).trunks.find((row) => row.id === shared)!;
  await assert.rejects(
    service.updateTrunk(shared, trunk(shared, tenantA, 3), sharedRow.revision, actor),
    code('VALIDATION_FAILED', 'tenantId', 'OTHER_TENANT_NUMBERS'),
  );

  // optimistic concurrency: the second save from the same revision loses
  const before = (await service.overview()).trunks.find((row) => row.id === trunkA)!;
  await service.updateTrunk(
    trunkA,
    trunk(trunkA, tenantA, 1, { provider: 'Carrier A2', reason: 'renamed carrier' }),
    before.revision,
    actor,
  );
  await assert.rejects(
    service.updateTrunk(trunkA, trunk(trunkA, tenantA, 1), before.revision, actor),
    code('REVISION_CONFLICT'),
  );
  await assert.rejects(
    service.updateTrunk(`missing-${run}`, trunk('missing', tenantA, 50), 1, actor),
    code('NOT_FOUND'),
  );

  const view = await service.overview();
  const a = view.trunks.find((row) => row.id === trunkA)!;
  assert.equal(a.provider, 'Carrier A2');
  assert.equal(a.revision, before.revision + 1);
  assert.equal(a.numberCount, 1);
  assert.equal(a.tenant?.tenantId, tenantA);
  assert.equal(a.sourceIp, `10.94.${octet}.1`);
  const sharedNumber = view.numbers.find((row) => row.e164 === didShared)!;
  assert.equal(sharedNumber.routeKind, 'PHONE');
  assert.equal(sharedNumber.tenant?.tenantId, tenantB);
  assert.equal(view.tenants.find((row) => row.sipDomain === domains[0])?.numberCount, 1);
  assert.ok(!view.availableTenants.some((row) => row.tenantId === tenantA));

  // the audit trail names the operator and the reason, and lists only the columns that changed
  const history = await service.changes('trunk', trunkA);
  assert.equal(history[0]!.action, 'update');
  assert.equal(history[0]!.actor, actor);
  assert.equal(history[0]!.reason, 'renamed carrier');
  assert.deepEqual(history[0]!.changedFields, ['provider']);
  assert.equal(history.at(-1)!.action, 'create');

  // removal only after turning off, and a trunk only once it has no number
  const numberRow = view.numbers.find((row) => row.e164 === didA)!;
  await assert.rejects(
    service.deleteNumber(
      didA,
      voiceEdgeRemoval({ reason: 'returned', expectedRevision: numberRow.revision }),
      actor,
    ),
    code('VALIDATION_FAILED', 'enabled', 'MUST_BE_OFF'),
  );
  await assert.rejects(
    service.deleteTrunk(
      trunkA,
      voiceEdgeRemoval({ reason: 'gone', expectedRevision: a.revision }),
      actor,
    ),
    code('VALIDATION_FAILED', 'enabled', 'MUST_BE_OFF'),
  );
  await service.updateNumber(
    didA,
    voiceEdgeNumberInput({
      tenantId: tenantA,
      trunkId: trunkA,
      routeTo: '2001',
      enabled: false,
      reason: 'returned',
    }),
    numberRow.revision,
    actor,
  );
  await service.updateTrunk(
    trunkA,
    trunk(trunkA, tenantA, 1, { provider: 'Carrier A2', enabled: false, reason: 'carrier ended' }),
    a.revision,
    actor,
  );
  await assert.rejects(
    service.deleteTrunk(
      trunkA,
      voiceEdgeRemoval({ reason: 'gone', expectedRevision: a.revision + 1 }),
      actor,
    ),
    code('VALIDATION_FAILED', 'trunk', 'HAS_NUMBERS'),
  );
  await service.deleteNumber(
    didA,
    voiceEdgeRemoval({ reason: 'returned', expectedRevision: numberRow.revision + 1 }),
    actor,
  );
  await service.deleteTrunk(
    trunkA,
    voiceEdgeRemoval({ reason: 'gone', expectedRevision: a.revision + 1 }),
    actor,
  );
  const deleted = await service.changes('trunk', trunkA);
  assert.equal(deleted[0]!.action, 'delete');
  assert.equal(deleted[0]!.reason, 'gone');

  // the ceiling of a tenant follows the same revision rule
  const edgeA = (await service.overview()).tenants.find((row) => row.sipDomain === domains[0])!;
  await service.setTenant(
    tenantA,
    voiceEdgeTenantInput({
      maxChannels: 4,
      enabled: false,
      reason: 'pause',
      expectedRevision: edgeA.revision,
    }),
    actor,
  );
  const paused = (await service.overview()).tenants.find((row) => row.sipDomain === domains[0])!;
  assert.equal(paused.maxChannels, 4);
  assert.equal(paused.enabled, false);

  // the platform role cannot write the audit table itself
  await assert.rejects(
    edge.$executeRaw`DELETE FROM edge_change WHERE actor = ${actor}`,
    /permission denied/,
  );
});

test('concurrent writers cannot bind a number to a trunk of another tenant, nor forge audit rows', async (t) => {
  const writerOne = new PrismaClient({ datasources: { db: { url: VOICE_EDGE_DATABASE_URL } } });
  const writerTwo = new PrismaClient({ datasources: { db: { url: VOICE_EDGE_DATABASE_URL } } });
  const edgeOwner = new PrismaClient({
    datasources: { db: { url: VOICE_EDGE_OWNER_DATABASE_URL } },
  });
  const run = randomUUID().slice(0, 8);
  const [domainA, domainB] = [`race-a-${run}.sip.test`, `race-b-${run}.sip.test`];
  const trunk = `race-${run}`;
  const e164 = `0299${parseInt(run.slice(0, 6), 16) % 1000000}`;
  await edgeOwner.$executeRaw`INSERT INTO tenant_edge (tenant_domain, max_channels) VALUES (${domainA}, 2), (${domainB}, 2)`;
  await edgeOwner.$executeRaw`INSERT INTO trunk (id, name, source_ip, host) VALUES (${trunk}, 'race', ${`198.51.${parseInt(run.slice(0, 2), 16)}.${parseInt(run.slice(2, 4), 16)}`}::inet, 'race.example')`;
  t.after(async () => {
    await edgeOwner.$executeRaw`DELETE FROM number WHERE trunk_id = ${trunk}`;
    await edgeOwner.$executeRaw`DELETE FROM trunk WHERE id = ${trunk}`;
    await edgeOwner.$executeRaw`DELETE FROM tenant_edge WHERE tenant_domain IN (${domainA}, ${domainB})`;
    await Promise.all([writerOne.$disconnect(), writerTwo.$disconnect(), edgeOwner.$disconnect()]);
  });

  // writer one adds a number of tenant A on the shared trunk and holds its transaction open while writer two
  // hands the trunk to tenant B; only one of them may succeed
  let ownerChange: Promise<unknown> | undefined;
  await writerOne.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT INTO number (e164, tenant_domain, trunk_id, route_to) VALUES (${e164}, ${domainA}, ${trunk}, '2000')`;
    ownerChange = writerTwo.$executeRaw`UPDATE trunk SET tenant_domain = ${domainB} WHERE id = ${trunk}`;
    ownerChange.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  await assert.rejects(ownerChange!, /has numbers of other tenants/);
  const [row] = await edgeOwner.$queryRaw<{ owner: string | null }[]>`
    SELECT tenant_domain AS owner FROM trunk WHERE id = ${trunk}`;
  assert.equal(row!.owner, null);

  // the platform role cannot attach the audit trigger to a table of its own to write made-up audit rows
  await assert.rejects(
    writerOne.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE trunk (id text) ON COMMIT DROP');
      await tx.$executeRawUnsafe(
        "CREATE TRIGGER forged AFTER INSERT ON pg_temp.trunk FOR EACH ROW EXECUTE FUNCTION public.edge_audit('id')",
      );
      await tx.$executeRawUnsafe("INSERT INTO pg_temp.trunk VALUES ('forged')");
    }),
    /permission denied|only for the voice edge tables/,
  );
});
