import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { RecordingCapture } from './recording-capture.js';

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

test('AM2.4 the capture state follows only what FreeSWITCH accepted', async (t) => {
  const tenantId = randomUUID();
  const interactionId = randomUUID();
  const recordingId = randomUUID();
  const callUuid = randomUUID();
  const telephonyNodeId = 'fs-capture';
  await owner.tenant.create({
    data: { id: tenantId, name: 'Capture', slug: tenantId, sipDomain: `${tenantId}.test` },
  });
  await owner.interaction.create({
    data: {
      id: interactionId,
      tenantId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
      externalId: callUuid,
    },
  });
  await owner.recording.create({
    data: {
      id: recordingId,
      tenantId,
      interactionId,
      storageKey: 'a.wav',
      telephonyPath: '/a.wav',
      startedAt: new Date(),
    },
  });
  t.after(async () => {
    await owner.recordingAuditEvent.deleteMany({ where: { tenantId } });
    await owner.recording.deleteMany({ where: { tenantId } });
    await owner.interaction.deleteMany({ where: { tenantId } });
    await owner.tenant.delete({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  const commands: string[] = [];
  let accepts = false;
  let meanwhile: (() => Promise<unknown>) | undefined;
  const capture = new RecordingCapture(application, {
    command: async (value) => {
      commands.push(value);
      if (!accepts) throw new Error('-ERR');
      await meanwhile?.();
      meanwhile = undefined;
    },
  });
  // as the API does it
  const ask = (pauseIntervals: object[], endedAt: Date | null = null) =>
    owner.recording.update({
      where: { id: recordingId },
      data: {
        pauseIntervals,
        endedAt,
        captureState: 'PENDING',
        captureRequest: { increment: 1 },
      },
    });
  const state = async () =>
    (await owner.recording.findUniqueOrThrow({ where: { id: recordingId } })).captureState;

  await ask([{ startedAt: 'a' }]);
  await capture.apply(tenantId, recordingId, { callUuid, telephonyNodeId });
  assert.equal(await state(), 'PENDING', 'refused by FreeSWITCH');
  accepts = true;
  await capture.apply(tenantId, recordingId, { callUuid, telephonyNodeId });
  assert.equal(await state(), 'PAUSED');
  // a command of another call, or of another tenant, does nothing
  await capture.apply(tenantId, recordingId, { callUuid: randomUUID(), telephonyNodeId });
  await capture.apply(randomUUID(), recordingId, { callUuid, telephonyNodeId });
  // resumed since: an old pause command that arrives again resumes too
  await ask([{ startedAt: 'a', endedAt: 'b' }]);
  await capture.apply(tenantId, recordingId, { callUuid, telephonyNodeId });
  assert.equal(await state(), 'RECORDING');
  // the Agent resumes while FreeSWITCH is still pausing: the answer to the pause confirms nothing
  await ask([{ startedAt: 'a' }]);
  meanwhile = () => ask([{ startedAt: 'a', endedAt: 'b' }]);
  await capture.apply(tenantId, recordingId, { callUuid, telephonyNodeId });
  assert.equal(await state(), 'PENDING');
  await capture.apply(tenantId, recordingId, { callUuid, telephonyNodeId });
  assert.equal(await state(), 'RECORDING');
  // the call is over
  await ask([{ startedAt: 'a' }], new Date());
  await capture.apply(tenantId, recordingId, { callUuid, telephonyNodeId });
  assert.deepEqual(commands, [
    `api uuid_record ${callUuid} pause /a.wav`,
    `api uuid_record ${callUuid} pause /a.wav`,
    `api uuid_record ${callUuid} resume /a.wav`,
    `api uuid_record ${callUuid} pause /a.wav`,
    `api uuid_record ${callUuid} resume /a.wav`,
  ]);
  const audit = await owner.recordingAuditEvent.findMany({
    where: { tenantId },
    orderBy: { createdAt: 'asc' },
  });
  assert.deepEqual(
    audit.map(({ action, details }) => [action, details]),
    [
      ['PAUSE_CONFIRMED', { captureRequest: 1 }],
      ['RESUME_CONFIRMED', { captureRequest: 2 }],
      ['RESUME_CONFIRMED', { captureRequest: 4 }],
    ],
  );
});
