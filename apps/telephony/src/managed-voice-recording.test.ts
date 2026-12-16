import assert from 'node:assert/strict';
import test from 'node:test';
import type { FreeSwitchEvent } from './freeswitch-normalizer.js';
import {
  ManagedRecordingTrigger,
  routeManagedOfferLegWithRecording,
  SegmentRecordings,
} from './managed-voice-recording.js';
import { RecordingTaskQueue } from './telephony-event-publisher.js';

const tenantId = '7f6b4b3e-1d0f-4c38-9a8c-9d5b0c6e2a11';
const caller = 'caller-uuid';
const bleg = 'bleg-uuid';
const managedVars = {
  variable_dcontact_tenant_id: tenantId,
  variable_dcontact_node_id: 'node-1',
  variable_dcontact_call_uuid: caller,
  variable_dcontact_offer_id: 'offer-1',
  variable_dcontact_agent_id: 'agent-1',
  variable_dcontact_bleg_uuid: bleg,
};
const numbers = { 'Caller-Caller-ID-Number': '0812345678', 'Caller-Destination-Number': '2000' };
const bridge = (uniqueId: string): FreeSwitchEvent => ({
  'Event-Name': 'CHANNEL_BRIDGE',
  'Unique-ID': uniqueId,
  'Bridge-A-Unique-ID': caller,
  ...numbers,
  ...managedVars,
});
const hangup = (uniqueId: string, extra: FreeSwitchEvent = {}): FreeSwitchEvent => ({
  'Event-Name': 'CHANNEL_HANGUP_COMPLETE',
  'Unique-ID': uniqueId,
  ...numbers,
  ...managedVars,
  ...extra,
});
const trigger = () =>
  new ManagedRecordingTrigger({
    telephonyNodeId: 'node-1',
    eventId: () => 'event-1',
    now: () => '2026-11-22T03:00:00.000Z',
  });

test('a bridge of a managed call produces call.answered for the customer call', () => {
  const event = trigger().decide(bridge(caller), tenantId);
  assert.equal(event?.type, 'call.answered');
  assert.equal(event?.tenantId, tenantId);
  assert.equal(event?.payload.callUuid, caller);
  assert.equal(event?.payload.vendor, 'freeswitch');
});

test('a repeated bridge from both legs does not start recording again, and it can start again after hangup', () => {
  const recording = trigger();
  assert.equal(recording.decide(bridge(caller), tenantId)?.type, 'call.answered');
  assert.equal(recording.decide(bridge(bleg), tenantId), undefined);
  assert.equal(recording.decide(bridge(caller), tenantId), undefined);
  assert.equal(
    recording.decide(hangup(caller, { variable_dcontact_offer_id: undefined }), tenantId)?.type,
    'call.hangup',
  );
  assert.equal(recording.pending, 0);
});

test('a hangup of the customer leg produces call.hangup but the Agent leg does not', () => {
  const recording = trigger();
  const customerLeg = recording.decide(hangup(caller), tenantId);
  assert.equal(customerLeg?.type, 'call.hangup');
  assert.equal(customerLeg?.payload.callUuid, caller);
  assert.equal(recording.decide(hangup(bleg), tenantId), undefined);
});

test('other events of a managed call and a bridge that does not meet all conditions do not start recording', () => {
  const recording = trigger();
  for (const name of ['CHANNEL_CREATE', 'CHANNEL_ANSWER']) {
    assert.equal(recording.decide({ ...bridge(caller), 'Event-Name': name }, tenantId), undefined);
  }
  assert.equal(
    recording.decide({ ...bridge(caller), variable_dcontact_offer_id: undefined }, tenantId),
    undefined,
  );
  assert.equal(
    recording.decide({ ...bridge(caller), 'Bridge-A-Unique-ID': 'other-call' }, tenantId),
    undefined,
  );
  assert.equal(recording.pending, 0);
});

test('a mismatched tenant or node is ignored without throwing', () => {
  const recording = trigger();
  assert.equal(recording.decide(bridge(caller), 'other-tenant'), undefined);
  assert.equal(
    recording.decide({ ...bridge(caller), variable_dcontact_node_id: 'other-node' }, tenantId),
    undefined,
  );
});

test('the offer leg still closes recording when the managed runtime throws, and is not called when the tenant is not a uuid', async () => {
  const recorded: string[] = [];
  const record = async (source: FreeSwitchEvent, tenant: string) => {
    recorded.push(`${source['Event-Name']}:${tenant}`);
  };
  await assert.rejects(
    routeManagedOfferLegWithRecording(
      hangup(caller),
      async () => {
        throw new Error('lock timeout');
      },
      record,
    ),
    /lock timeout/,
  );
  assert.deepEqual(recorded, [`CHANNEL_HANGUP_COMPLETE:${tenantId}`]);
  assert.equal(
    await routeManagedOfferLegWithRecording(
      hangup(caller, { variable_dcontact_tenant_id: 'not-a-uuid' }),
      async () => 'ignored',
      record,
    ),
    'ignored',
  );
  assert.equal(recorded.length, 1);
});

test('the set of calls remembered as already recording has a cap, to avoid leaks when hangup never arrives', () => {
  const subject = trigger();
  for (let index = 0; index < 1_005; index += 1) {
    const uuid = `caller-${index}`;
    subject.decide(
      {
        ...bridge(uuid),
        'Bridge-A-Unique-ID': uuid,
        variable_dcontact_call_uuid: uuid,
      },
      tenantId,
    );
  }
  assert.equal(subject.pending, 1_000);
});

test('#1267 the bridge with the next Agent of the same call starts another recording', () => {
  const recording = trigger();
  const next = {
    variable_dcontact_offer_id: 'offer-2',
    variable_dcontact_agent_id: 'agent-2',
    variable_dcontact_bleg_uuid: 'bleg-2',
  };
  assert.equal(recording.decide(bridge(caller), tenantId)?.type, 'call.answered');
  assert.equal(
    recording.decide({ ...bridge(caller), ...next }, tenantId)?.type,
    'call.answered',
    'the second Agent',
  );
  assert.equal(recording.decide({ ...bridge('bleg-2'), ...next }, tenantId), undefined);
});

/** the recording tasks of one call with a scripted FreeSWITCH */
function closing(
  options: { open?: boolean; ended?: () => Promise<void>; archived?: () => Promise<void> } = {},
) {
  const steps: string[] = [];
  const recordingTasks = new RecordingTaskQueue();
  const close = (budgetMs?: number) =>
    new SegmentRecordings({
      // closing the recording of the work that has the call needs no other row
      database: undefined as never,
      esl: {
        request: async (command) => {
          steps.push(command);
          if (command.includes('uuid_buglist')) return options.open ? 'session_record' : '';
          // FreeSWITCH refuses when nothing is recorded, which is no failure
          return '-ERR Cannot stop record session!';
        },
      },
      recordings: {
        beginForAnsweredCall: async () => undefined,
        endForHungupCall: async (event) => {
          await options.ended?.();
          steps.push(`end ${event.payload.callUuid}`);
          return { id: 'recording-1', storageKey: 'key', telephonyPath: '/recordings/1.wav' };
        },
        archiveEndedRecording: async (_, recording) => {
          await options.archived?.();
          steps.push(`archive ${recording.id}`);
        },
      },
      recordingTasks,
      eventId: () => 'event-1',
      now: () => '2026-12-16T03:00:00.000Z',
      log: () => {},
      ...(budgetMs ? { budgetMs } : {}),
    }).close({ tenantId, callUuid: caller, telephonyNodeId: 'node-1' });
  return { steps, recordingTasks, close };
}

test('#1267 the file of the first Agent is closed behind its start, then ended and archived', async () => {
  const { steps, recordingTasks, close } = closing();
  // the start of the recording still waits for the storage
  void recordingTasks.run(
    caller,
    async () => {
      void recordingTasks.run(
        `${caller}:media`,
        async () => {
          await new Promise((done) => setTimeout(done, 20));
          steps.push('start');
        },
        () => {},
      );
    },
    () => {},
  );
  await close();
  assert.equal(await recordingTasks.drain(1_000), true);
  assert.deepEqual(steps, [
    'start',
    `api uuid_record ${caller} stop all`,
    `api uuid_buglist ${caller}`,
    `end ${caller}`,
    'archive recording-1',
  ]);
});

test('#1267 the transfer waits while the file may be open, the row is not ended or it takes too long', async () => {
  const open = closing({ open: true });
  await assert.rejects(open.close(), /RECORDING_STILL_OPEN/);
  assert.equal(
    open.steps.some((step) => step.startsWith('end')),
    false,
  );
  const failing = closing({ ended: () => Promise.reject(new Error('database away')) });
  await assert.rejects(failing.close(), /database away/);
  const slow = closing({ ended: () => new Promise((done) => setTimeout(done, 100)) });
  await assert.rejects(slow.close(20), /RECORDING_CLOSE_TIMEOUT/);
  await slow.recordingTasks.drain(1_000);
});

test('#1267 the recording of the next Agent starts while the first file is still being stored', async () => {
  let stored!: () => void;
  const { steps, recordingTasks, close } = closing({
    archived: () => new Promise((done) => (stored = done)),
  });
  await close();
  await recordingTasks.run(
    `${caller}:media`,
    async () => {
      steps.push('start of the next');
    },
    () => {},
  );
  assert.equal(steps.at(-1), 'start of the next');
  stored();
  assert.equal(await recordingTasks.drain(1_000), true);
  assert.equal(steps.at(-1), 'archive recording-1');
});

test('#1267 a close nobody waits for does not touch the recording when its turn comes', async () => {
  const { steps, recordingTasks, close } = closing();
  let release!: () => void;
  void recordingTasks.run(
    `${caller}:media`,
    () => new Promise<void>((done) => (release = done)),
    () => {},
  );
  await assert.rejects(close(20), /RECORDING_CLOSE_TIMEOUT/);
  release();
  assert.equal(await recordingTasks.drain(1_000), true);
  assert.deepEqual(steps, []);
});
