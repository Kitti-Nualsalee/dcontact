import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { SegmentRecordings } from './managed-voice-recording.js';
import { RecordingCapture } from './recording-capture.js';
import { RecordingTaskQueue } from './telephony-event-publisher.js';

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
after(() => Promise.all([owner.$disconnect(), application.$disconnect()]));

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

test('#1267 during a consult nothing the Agent asks for reaches the file; it is done when the customer is back', async (t) => {
  const [tenantId, callUuid] = [randomUUID(), randomUUID()];
  const call = { tenantId, callUuid, telephonyNodeId: 'fs-consult' };
  await owner.tenant.create({
    data: { id: tenantId, name: 'Consult', slug: tenantId, sipDomain: `${tenantId}.test` },
  });
  const interaction = await owner.interaction.create({
    data: {
      tenantId,
      channel: 'VOICE',
      direction: 'INBOUND',
      state: 'ACTIVE',
      externalId: callUuid,
      metadata: { vendor: 'freeswitch', telephonyNodeId: call.telephonyNodeId },
    },
  });
  const recording = await owner.recording.create({
    data: {
      tenantId,
      interactionId: interaction.id,
      storageKey: 'b.wav',
      telephonyPath: '/b.wav',
      startedAt: new Date(),
    },
  });
  t.after(async () => {
    await owner.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET LOCAL session_replication_role = replica`;
      await transaction.voiceTransfer.deleteMany({ where: { tenantId } });
      await transaction.recordingAuditEvent.deleteMany({ where: { tenantId } });
      await transaction.recording.deleteMany({ where: { tenantId } });
      await transaction.interaction.deleteMany({ where: { tenantId } });
      await transaction.tenant.deleteMany({ where: { id: tenantId } });
    });
  });
  const sent: string[] = [];
  let refuse = 0;
  const request = async (value: string) => {
    sent.push(value);
    return refuse-- > 0 ? '-ERR Cannot resume' : '+OK Success';
  };
  const logged: string[] = [];
  const recordings = new SegmentRecordings({
    database: application,
    esl: { request },
    recordings: {} as never,
    recordingTasks: new RecordingTaskQueue(),
    eventId: randomUUID,
    now: () => new Date().toISOString(),
    log: (message) => void logged.push(message),
    resumeRetriesMs: [20, 20, 20],
  });
  await recordings.resume(call);
  assert.equal(sent.length, 0, 'a call without a consult is left alone');

  const transferId = randomUUID();
  const transfer = (data: object) =>
    owner.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET LOCAL session_replication_role = replica`;
      await transaction.voiceTransfer.upsert({
        where: { tenantId_id: { tenantId, id: transferId } },
        create: {
          tenantId,
          id: transferId,
          fromInteractionId: interaction.id,
          kind: 'CONSULT',
          requestedByAgentId: randomUUID(),
          targetAgentId: randomUUID(),
        },
        update: data,
      });
    });
  await transfer({});
  await recordings.pause(call);
  const ask = (pauseIntervals: object[]) =>
    owner.recording.update({
      where: { id: recording.id },
      data: { pauseIntervals, captureState: 'PENDING', captureRequest: { increment: 1 } },
    });
  const capture = new RecordingCapture(application, {
    command: async (value) => void sent.push(value),
  });
  await ask([{ startedAt: 'a' }]);
  await capture.apply(tenantId, recording.id, call);
  await ask([{ startedAt: 'a', endedAt: 'b' }]);
  await capture.apply(tenantId, recording.id, call);
  assert.deepEqual(sent.splice(0), [`api uuid_record ${callUuid} pause /b.wav`]);
  await recordings.resume(call);
  assert.deepEqual(sent.splice(0), [`api uuid_record ${callUuid} resume /b.wav`]);
  const row = () => owner.recording.findUniqueOrThrow({ where: { id: recording.id } });
  assert.equal((await row()).captureState, 'RECORDING');
  assert.deepEqual(logged, []);
  // FreeSWITCH does not take it at first: the call goes on and the file is tried again
  await recordings.pause(call);
  const customerHeldAt = new Date();
  await transfer({
    status: 'RETURNED',
    reason: 'NO_ANSWER',
    customerHeldAt,
    endedAt: customerHeldAt,
  });
  sent.length = 0;
  refuse = 3;
  await recordings.resume(call);
  assert.equal(logged.length, 1);
  await new Promise((done) => setTimeout(done, 400));
  assert.deepEqual(sent.splice(0), Array(4).fill(`api uuid_record ${callUuid} resume /b.wav`));
  assert.equal(logged.length, 1);
  // a pause the Agent asked for outlives the consult
  await ask([{ startedAt: 'c' }]);
  await recordings.resume(call);
  assert.equal(sent.length, 0);
  assert.equal((await row()).captureState, 'PAUSED');
  const audit = await owner.recordingAuditEvent.findMany({
    where: { tenantId },
    orderBy: { createdAt: 'asc' },
  });
  assert.deepEqual(
    audit.map(({ action, details }) => [action, details]),
    [
      ['PAUSE_CONFIRMED', { by: 'CONSULT' }],
      ['RESUME_CONFIRMED', { by: 'CONSULT' }],
      ['RESUME_CONFIRMED', { captureRequest: 2 }],
      ['PAUSE_CONFIRMED', { by: 'CONSULT' }],
      ['RESUME_CONFIRMED', { by: 'CONSULT' }],
      ['PAUSE_CONFIRMED', { captureRequest: 3 }],
    ],
  );
});
