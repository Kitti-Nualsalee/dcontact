import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { runSoloVoiceControl } from './solo-voice-control.js';

test('first-ever on for a fresh tenant under RLS: status, on, status, off, status', async (context) => {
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
  const userId = randomUUID();
  const sipDomain = `${tenantId}.solo-control.test`;
  await owner.tenant.create({
    data: { id: tenantId, name: 'Solo control test', slug: `solo-ctl-${tenantId}`, sipDomain },
  });
  context.after(async () => {
    await owner.dlVoiceAuditEvent.deleteMany({ where: { tenantId } });
    await owner.dlVoiceAllowlistEntry.deleteMany({ where: { tenantId } });
    await owner.dlVoiceScopeGate.deleteMany({ where: { tenantId } });
    await owner.contactIdentity.deleteMany({ where: { tenantId } });
    await owner.contact.deleteMany({ where: { tenantId } });
    await owner.user.deleteMany({ where: { tenantId } });
    await owner.tenant.delete({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  await owner.user.create({
    data: {
      id: userId,
      tenantId,
      role: 'AGENT',
      extension: '1101',
      email: `agent-${userId}@solo-control.test`,
      displayName: 'Solo control agent',
      passwordHash: 'test',
    },
  });
  const run = (args: string[]) =>
    runSoloVoiceControl(application, args, {
      tenantId,
      nodeId: 'fs-solo',
      sipDomain,
      testCustomers: '1990:answer,1991:noanswer,1992:busy',
      runtimeEnabled: true,
    }) as Promise<Record<string, unknown>>;

  assert.equal((await run(['status'])).businessState, 'ABSENT');
  assert.equal((await run(['on', 'operator:it'])).status, 'SANDBOX_ENABLED');
  const on = await run(['status']);
  assert.equal(on.businessState, 'SANDBOX');
  assert.equal(on.technicalSwitchOn, true);
  assert.equal(on.allowlistEntries, 3);

  const gate = await owner.dlVoiceScopeGate.findFirstOrThrow({ where: { tenantId } });
  assert.equal(gate.telephonyNodeId, 'fs-solo');
  assert.equal(gate.businessState, 'SANDBOX');
  assert.equal(gate.capPerMinute, 6);
  assert.equal(gate.agentCapPerDay, 100);
  assert.equal(
    await owner.dlVoiceAllowlistEntry.count({ where: { tenantId, revokedAt: null } }),
    3,
  );
  const identities = await owner.contactIdentity.findMany({ where: { tenantId, type: 'PHONE' } });
  assert.deepEqual(identities.map((identity) => identity.value).sort(), ['1990', '1991', '1992']);
  const audits = await owner.dlVoiceAuditEvent.findMany({ where: { tenantId } });
  assert.ok(audits.length > 0 && audits.every((audit) => audit.actorRef === 'operator:it'));
  assert.ok(audits.some((audit) => audit.code === 'VOICE_SWITCH_ENABLED'));

  assert.equal((await run(['off', 'operator:it'])).status, 'DISABLED');
  assert.equal((await run(['status'])).technicalSwitchOn, false);
  // a number removed from the configuration is revoked with an audit row of the operator
  const narrowed = await runSoloVoiceControl(application, ['on', 'operator:it2'], {
    tenantId,
    nodeId: 'fs-solo',
    sipDomain,
    testCustomers: '1990:answer,1991:noanswer',
    runtimeEnabled: true,
  });
  assert.equal((narrowed as { revoked: number }).revoked, 1);
  const revoked = await owner.dlVoiceAuditEvent.findMany({
    where: { tenantId, code: 'VOICE_ALLOWLIST_REVOKED' },
  });
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0]!.actorRef, 'operator:it2');
  // a second on reuses the contacts and the gate
  assert.equal((await run(['on', 'operator:it'])).status, 'SANDBOX_ENABLED');
  assert.equal(await owner.contactIdentity.count({ where: { tenantId } }), 3);
});
