import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { configuredAgentSipCredentialService } from './agent-sip-credentials.js';
import { phoneLineUsername } from './phone-line-credentials.js';
import { VoiceDeviceError, VoiceDeviceStore } from './voice-device-store.js';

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

test('#1112 Phone line: a connected D-Phone of a Phone user gets its own SIP identity, rung through phone-<extension>', async (t) => {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const deviceId = randomUUID();
  const sipDomain = `${tenantId}.sip.test`;
  await owner.tenant.create({
    data: { id: tenantId, name: `Phone ${tenantId}`, slug: `phone-${tenantId}`, sipDomain },
  });
  await owner.tenantPlanBinding.create({
    data: {
      tenantId,
      planCode: 'growth',
      planVersion: 1,
      snapshotDigest: '0'.repeat(64),
      entitlements: { module_phone: true },
      provisioningRequestId: randomUUID(),
    },
  });
  // not an Agent: the Phone line needs no work-session lease
  await owner.user.create({
    data: {
      id: userId,
      tenantId,
      email: `phone-${userId}@sip.test`,
      passwordHash: 'test',
      displayName: 'Phone User',
      role: 'SUPERVISOR',
      extension: '7200',
    },
  });
  await owner.agentVoiceDevice.create({
    data: {
      tenantId,
      id: deviceId,
      userId,
      kind: 'desktop',
      label: 'D-Phone',
      appVersion: '1.0.0',
      capabilities: ['sip'],
      connectionId: randomUUID(),
      connectedAt: new Date(),
      lastSeenAt: new Date(),
      createdAt: new Date(Date.now() - 3_600_000),
    },
  });
  t.after(async () => {
    await owner.phoneLineCredential.deleteMany({ where: { tenantId } });
    await owner.agentSipCredential.deleteMany({ where: { tenantId } });
    await owner.agentWorkSessionEvent.deleteMany({ where: { tenantId } });
    await owner.agentWorkSessionLease.deleteMany({ where: { tenantId } });
    await owner.agentStateLog.deleteMany({ where: { tenantId } });
    await owner.agentVoiceDeviceEvent.deleteMany({ where: { tenantId } });
    await owner.agentVoiceDevice.deleteMany({ where: { tenantId } });
    await owner.user.deleteMany({ where: { tenantId } });
    await owner.tenantPlanBinding.deleteMany({ where: { tenantId } });
    await owner.tenant.delete({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });

  const credentials = configuredAgentSipCredentialService(application, {
    SIP_BROWSER_NODES_JSON: JSON.stringify([
      {
        telephonyNodeId: 'fs-local',
        wssUrl: 'ws://localhost:5066',
        directoryPassword: 'directory-test-secret',
      },
    ]),
  });
  const lookup = (user: string, action = 'sip_auth', telephonyNodeId = 'fs-local') =>
    credentials.phoneLineDirectory({ telephonyNodeId, user, sipDomain, action });

  const line = await credentials.issuePhoneLine({ tenantId, userId, deviceId });
  const username = phoneLineUsername(deviceId);
  assert.equal(line.authorizationUsername, username);
  assert.equal(line.extension, username);
  assert.equal(line.leaseId, deviceId);
  assert.equal(line.sipDomain, sipDomain);

  const a1 = createHash('md5')
    .update(`${username}:${sipDomain}:${line.authorizationPassword}`)
    .digest('hex');
  const entry = await lookup(username);
  assert.ok(entry?.includes(`<param name="a1-hash" value="${a1}"/>`));
  // registered for calls to it only: there is no dialplan context to place calls from
  assert.ok(entry?.includes('<variable name="user_context" value="dcontact-phone-line"/>'));
  assert.equal(await lookup(username, 'sip_auth', 'fs-other'), null);
  // the extension is still the lease identity: the Phone line never answers for it
  assert.equal(
    await credentials.directory({ telephonyNodeId: 'fs-local', extension: '7200', sipDomain }),
    null,
  );

  const fork = await lookup('phone-7200', 'user_call');
  assert.ok(fork?.includes(`\${sofia_contact(*/${username}@\${dialed_domain})}`));
  assert.equal(await lookup('phone-7200', 'sip_auth'), null, 'never something to register as');
  assert.equal(await lookup('phone-7999', 'user_call'), null);

  // a new issue rotates the password
  const again = await credentials.issuePhoneLine({ tenantId, userId, deviceId });
  assert.notEqual(again.authorizationPassword, line.authorizationPassword);
  assert.ok(!(await lookup(username))?.includes(a1));

  // offline: neither the device nor the fork answers
  await owner.agentVoiceDevice.update({
    where: { tenantId_id: { tenantId, id: deviceId } },
    data: { connectionId: null, connectedAt: null },
  });
  assert.equal(await lookup(username), null);
  assert.equal(await lookup('phone-7200', 'user_call'), null);
  await assert.rejects(credentials.issuePhoneLine({ tenantId, userId, deviceId }), {
    status: 403,
  });

  // seen too long ago counts as offline as well
  await owner.agentVoiceDevice.update({
    where: { tenantId_id: { tenantId, id: deviceId } },
    data: {
      connectionId: randomUUID(),
      connectedAt: new Date(Date.now() - 5 * 60_000),
      lastSeenAt: new Date(Date.now() - 5 * 60_000),
    },
  });
  assert.equal(await lookup(username), null);
  await owner.agentVoiceDevice.update({
    where: { tenantId_id: { tenantId, id: deviceId } },
    data: { lastSeenAt: new Date() },
  });
  assert.ok(await lookup(username));

  // a tenant without Phone gets nothing
  await owner.tenantPlanBinding.update({
    where: { tenantId },
    data: { entitlements: { module_phone: false } },
  });
  assert.equal(await lookup(username), null);
  await assert.rejects(credentials.issuePhoneLine({ tenantId, userId, deviceId }), {
    status: 403,
  });
  await owner.tenantPlanBinding.update({
    where: { tenantId },
    data: { entitlements: { module_phone: true } },
  });

  // a disabled account or a revoked credential stops ringing
  await owner.user.update({ where: { id: userId }, data: { isActive: false } });
  assert.equal(await lookup(username), null);
  assert.equal(await lookup('phone-7200', 'user_call'), null);
  await owner.user.update({ where: { id: userId }, data: { isActive: true } });
  await owner.phoneLineCredential.updateMany({
    where: { tenantId },
    data: { revokedAt: new Date() },
  });
  assert.equal(await lookup(username), null);

  // through the Device Hub store: a Phone user who is not an Agent registers a device and gets the Phone line;
  // without `phone.use` the same request is refused as before
  await owner.phoneLineCredential.updateMany({ where: { tenantId }, data: { revokedAt: null } });
  const store = new VoiceDeviceStore(application, { sipCredentials: credentials });
  const actor = { tenantId, userId };
  const registration = {
    kind: 'desktop' as const,
    label: 'D-Phone 2',
    appVersion: '1.0.0',
    capabilities: ['sip' as const],
    connectionId: randomUUID(),
    correlationId: 'phone-line-store',
  };
  await assert.rejects(store.register(actor, registration), (error: unknown) => {
    assert.ok(error instanceof VoiceDeviceError);
    assert.equal(error.code, 'AGENT_NOT_FOUND');
    return true;
  });
  const second = await store.register(actor, { ...registration, phoneLine: true });
  assert.equal(second.attachedLeaseId, null);
  await assert.rejects(store.issueCredentials(actor, second.deviceId), (error: unknown) => {
    assert.ok(error instanceof VoiceDeviceError);
    assert.equal(error.code, 'DEVICE_NOT_ATTACHED');
    return true;
  });
  const secondLine = await store.issueCredentials(actor, second.deviceId, { phoneLine: true });
  assert.equal(secondLine.authorizationUsername, phoneLineUsername(second.deviceId));
  // both devices ring on a Phone call
  const both = await lookup('phone-7200', 'user_call');
  assert.ok(both?.includes(phoneLineUsername(second.deviceId)));
  assert.ok(both?.includes(username));

  // attached to a lease the device registers the lease identity instead: the Phone line refuses it, and the fork
  // rings the lease identity once
  await owner.user.update({ where: { id: userId }, data: { role: 'AGENT' } });
  const leaseId = randomUUID();
  await owner.agentWorkSessionLease.create({
    data: {
      id: leaseId,
      tenantId,
      userId,
      surface: 'workspace',
      acquiredAt: new Date(),
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      voiceDeviceId: deviceId,
    },
  });
  await owner.agentSipCredential.create({
    data: {
      workSessionLeaseId: leaseId,
      tenantId,
      userId,
      extension: '7200',
      sipDomain,
      telephonyNodeId: 'fs-local',
      a1Hash: '0'.repeat(32),
      issuedAt: new Date(),
    },
  });
  assert.equal(await lookup(username), null);
  const withLease = await lookup('phone-7200', 'user_call');
  assert.ok(withLease?.includes(`\${sofia_contact(*/7200@\${dialed_domain})}`));
  assert.ok(!withLease?.includes(username), 'the device on the lease is not rung twice');
  assert.ok(withLease?.includes(phoneLineUsername(second.deviceId)));
  await owner.agentWorkSessionLease.update({
    where: { id: leaseId },
    data: { releasedAt: new Date(), releaseReason: 'released', voiceDeviceId: null },
  });
  assert.ok(await lookup(username));
  assert.ok(!(await lookup('phone-7200', 'user_call'))?.includes('*/7200@'));

  // another tenant's domain never finds this tenant's identities
  const otherTenant = randomUUID();
  await owner.tenant.create({
    data: {
      id: otherTenant,
      name: `Phone ${otherTenant}`,
      slug: `phone-${otherTenant}`,
      sipDomain: `${otherTenant}.sip.test`,
    },
  });
  await owner.tenantPlanBinding.create({
    data: {
      tenantId: otherTenant,
      planCode: 'growth',
      planVersion: 1,
      snapshotDigest: '0'.repeat(64),
      entitlements: { module_phone: true },
      provisioningRequestId: randomUUID(),
    },
  });
  const foreign = (user: string, action: string) =>
    credentials.phoneLineDirectory({
      telephonyNodeId: 'fs-local',
      user,
      sipDomain: `${otherTenant}.sip.test`,
      action,
    });
  assert.equal(await foreign(username, 'sip_auth'), null);
  assert.equal(await foreign('phone-7200', 'user_call'), null);
  await owner.tenantPlanBinding.delete({ where: { tenantId: otherTenant } });
  await owner.tenant.delete({ where: { id: otherTenant } });

  // the application role revokes, never deletes
  await assert.rejects(
    application.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.tenant_id', '${tenantId}', true)`);
      await tx.$executeRawUnsafe(
        `DELETE FROM phone_line_credentials WHERE tenant_id = '${tenantId}'`,
      );
    }),
    /permission denied/,
  );

  // a device revoked through the Hub store loses its Phone line
  await store.revoke(actor, second.deviceId, 'phone-line-revoke');
  const revoked = await owner.phoneLineCredential.findUnique({
    where: { tenantId_deviceId: { tenantId, deviceId: second.deviceId } },
    select: { revokedAt: true },
  });
  assert.ok(revoked?.revokedAt);
});
