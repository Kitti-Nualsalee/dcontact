import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@d-contact/db';
import { MANAGED_SWEEP_FIRST_MS, ManagedCallSweep } from './managed-call-sweep.js';
import { QmTranscriptionWorkflow } from './qm-transcription-workflow.js';

const owner = new PrismaClient();
// the worker runs as the app role, so row level security applies to what it sweeps
const application = new PrismaClient({
  datasources: {
    db: {
      url:
        process.env.APPLICATION_DATABASE_URL ??
        'postgresql://dcontact_app:dcontact_app@localhost:5433/dcontact?schema=public',
    },
  },
});

test('AM2.4 ended calls of managed queues get one transcription job each', async (t) => {
  const tenantId = randomUUID();
  const queueId = randomUUID();
  await owner.tenant.create({
    data: { id: tenantId, name: 'Sweep', slug: tenantId, sipDomain: `${tenantId}.test` },
  });
  await owner.queue.create({
    data: {
      id: queueId,
      tenantId,
      name: 'Sweep',
      channels: ['VOICE'],
      transcriptionMode: 'AUTOMATIC',
      transcriptionLanguage: 'en-US',
    },
  });
  t.after(async () => {
    await owner.qmAuditEvent.deleteMany({ where: { tenantId } });
    await owner.qmTranscriptionJob.deleteMany({ where: { tenantId } });
    await owner.recording.deleteMany({ where: { tenantId } });
    await owner.interactionEvent.deleteMany({ where: { tenantId } });
    await owner.interaction.deleteMany({ where: { tenantId } });
    await owner.queue.deleteMany({ where: { tenantId } });
    await owner.tenant.delete({ where: { id: tenantId } });
    await Promise.all([owner.$disconnect(), application.$disconnect()]);
  });
  const now = new Date();
  const call = async (
    options: { asked?: boolean; recorded?: 'ended' | 'open' | 'none'; endedAt?: Date } = {},
  ) => {
    const id = randomUUID();
    const endedAt = options.endedAt ?? now;
    await owner.interaction.create({
      data: {
        id,
        tenantId,
        channel: 'VOICE',
        direction: 'INBOUND',
        state: 'WRAPUP',
        queueId,
        endedAt,
      },
    });
    await owner.interactionEvent.create({
      data: {
        tenantId,
        interactionId: id,
        type: 'interaction.ended',
        payload: options.asked === false ? {} : { transcription: 'AUTOMATIC' },
        createdAt: endedAt,
      },
    });
    if (options.recorded !== 'none')
      await owner.recording.create({
        data: {
          tenantId,
          interactionId: id,
          storageKey: `${id}.wav`,
          telephonyPath: `/${id}.wav`,
          startedAt: endedAt,
          endedAt: options.recorded === 'open' ? null : endedAt,
        },
      });
    return id;
  };
  const published: string[] = [];
  const workflow = new QmTranscriptionWorkflow(application, {
    publish: async ({ job, tenantId: of }) => {
      if (of === tenantId) published.push(job.interactionId);
    },
  });
  const jobs = async () =>
    (await owner.qmTranscriptionJob.findMany({ where: { tenantId } })).map(
      (job) => job.interactionId,
    );

  const wanted = await call();
  const late = await call({ recorded: 'open' });
  await call({ asked: false });
  await call({ recorded: 'none' });
  await call({ endedAt: new Date(now.getTime() - MANAGED_SWEEP_FIRST_MS - 60_000) });
  const sweep = new ManagedCallSweep(application, workflow);
  await sweep.sweep(now);
  assert.deepEqual(await jobs(), [wanted]);
  assert.deepEqual(published, [wanted]);
  const job = await owner.qmTranscriptionJob.findFirstOrThrow({ where: { tenantId } });
  assert.equal(job.languageHint, 'en-US');
  assert.equal(job.trigger, 'AUTOMATIC');
  assert.equal(job.sourceEventId, null);

  // the recording is closed a little later, and the call before it is not asked for again
  await owner.recording.updateMany({
    where: { tenantId, interactionId: late },
    data: { endedAt: now },
  });
  await sweep.sweep(new Date(now.getTime() + 15_000));
  assert.deepEqual((await jobs()).sort(), [wanted, late].sort());
  assert.equal(published.length, 2);

  // switched off before the sweep came by
  await owner.queue.update({ where: { id: queueId }, data: { transcriptionMode: 'OFF' } });
  await call();
  await sweep.sweep(new Date(now.getTime() + 30_000));
  assert.equal((await jobs()).length, 2);

  // a call that fails stays in the window of the next pass
  await owner.queue.update({ where: { id: queueId }, data: { transcriptionMode: 'AUTOMATIC' } });
  const failing = new ManagedCallSweep(application, {
    ensureAutomaticJob: async () => {
      throw new Error('no database');
    },
  });
  assert.deepEqual(await failing.sweep(now), []);
  assert.equal((await sweep.sweep(new Date(now.getTime() + 45_000))).length, 1);

  // two workers at once: one job, and neither fails
  const both = await call();
  const pair = await Promise.all([
    workflow.ensureAutomaticJob(tenantId, both),
    workflow.ensureAutomaticJob(tenantId, both),
  ]);
  assert.equal(pair[0]!.jobId, pair[1]!.jobId);
  assert.equal(published.filter((id) => id === both).length, 1);
});
