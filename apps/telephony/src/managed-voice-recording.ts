import type { KafkaEventEnvelope } from '@d-contact/kafka';
import type { TelephonyCallEvent } from '@d-contact/shared';
import type { ManagedVoiceEslTransport } from './managed-voice-adapter.js';
import { normalizeFreeSwitchEvent, type FreeSwitchEvent } from './freeswitch-normalizer.js';
import { normalizeManagedVoiceEvent } from './managed-voice-events.js';
import type { TelephonyRecordingLifecycle } from './recording-lifecycle.js';
import type { RecordingTaskQueue } from './telephony-event-publisher.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Cap on calls remembered as already recording, guarding against the customer-leg hangup never arriving (e.g. ESL dropped) */
const maxBegun = 1_000;

/**
 * #991: events of a leg with `dcontact_offer_id` (after the adapter sets it on the customer leg before bridge, they come this way too)
 * The recording cycle always runs even when the managed runtime throws, because if the customer hangs up while the database hiccups
 * the recording row would have no endedAt and the archive retry would never pick it up. The lifecycle checks tenant/interaction/queue itself from the DB
 */
export async function routeManagedOfferLegWithRecording<T>(
  source: FreeSwitchEvent,
  route: () => Promise<T>,
  record: (source: FreeSwitchEvent, tenantId: string) => Promise<void>,
): Promise<T> {
  const tenantId = source.variable_dcontact_tenant_id;
  try {
    return await route();
  } finally {
    if (typeof tenantId === 'string' && uuidPattern.test(tenantId)) await record(source, tenantId);
  }
}

/**
 * #991: managed calls do not go through Kafka/the legacy router, so they do not go through `publishTelephonyCallEvent` either.
 * This decides which ESL events of a managed call start/close the existing recording cycle
 * (recording-lifecycle checks `queue.recordingEnabled` itself, so it need not be known here)
 * - start: a CHANNEL_BRIDGE that binds the customer call to the Agent that managed sent an offer to (with offer/agent/B-leg all present)
 * - close: CHANNEL_HANGUP_COMPLETE of the customer leg (the Unique-ID is the customer call, not the Agent leg)
 * It uses the same envelope as legacy (`call.answered`/`call.hangup`) so the lifecycle need not split into two paths
 */
export class ManagedRecordingTrigger {
  /**
   * The offer each call was told to start for: a repeated bridge (FreeSWITCH sends it from both legs) need not hit the
   * DB again, while the bridge with the next Agent after a transfer (#1267) is another recording
   */
  private readonly begun = new Map<string, string | undefined>();

  constructor(
    private readonly options: {
      telephonyNodeId: string;
      eventId(): string;
      now(): string;
    },
  ) {}

  /** Returns the envelope to send into the recording cycle, or undefined if this event is irrelevant */
  decide(
    source: FreeSwitchEvent,
    tenantId: string,
  ): KafkaEventEnvelope<TelephonyCallEvent> | undefined {
    let managed;
    try {
      managed = normalizeManagedVoiceEvent(source, tenantId, this.options.telephonyNodeId);
    } catch {
      return undefined;
    }
    if (!managed) return undefined;
    if (managed.type === 'call.bridge') {
      // A managed bridge must be the customer leg with the Agent: Bridge-A-Unique-ID matches the customer call the runtime holds.
      // #1061 a callback bridges the other way round (the Agent leg dials the customer), so the customer is the B side
      if (
        source['Bridge-A-Unique-ID'] !== managed.callUuid &&
        source['Bridge-B-Unique-ID'] !== managed.callUuid
      )
        return undefined;
      if (this.begun.has(managed.callUuid) && this.begun.get(managed.callUuid) === managed.offerId)
        return undefined;
      const event = this.envelope(source, tenantId, 'call.answered');
      if (event) {
        if (this.begun.size >= maxBegun) this.begun.delete(this.begun.keys().next().value!);
        this.begun.set(managed.callUuid, managed.offerId);
      }
      return event;
    }
    if (managed.type === 'call.hangup' && managed.offerId === undefined) {
      if (source['Unique-ID'] !== managed.callUuid) return undefined;
      this.begun.delete(managed.callUuid);
      return this.envelope(source, tenantId, 'call.hangup');
    }
    return undefined;
  }

  private envelope(
    source: FreeSwitchEvent,
    tenantId: string,
    type: 'call.answered' | 'call.hangup',
  ) {
    const event = normalizeFreeSwitchEvent(
      {
        ...source,
        'Event-Name': type === 'call.answered' ? 'CHANNEL_BRIDGE' : 'CHANNEL_HANGUP_COMPLETE',
      },
      {
        telephonyNodeId: this.options.telephonyNodeId,
        resolveTenantId: () => tenantId,
        resolveTenantIdForCall: () => tenantId,
        eventId: this.options.eventId,
        now: this.options.now,
      },
    );
    return event.type === type ? event : undefined;
  }

  get pending(): number {
    return this.begun.size;
  }
}

/**
 * The commands of every call on the node wait behind this, so it is short: when the start of the recording is stuck on
 * the storage (up to 5 seconds), the hold comes again
 */
const closeBudgetMs = 2_000;

/**
 * #1267: ends the recording of the Agent who transferred the call, while the customer waits and before the Router ends
 * that Agent's work: `endForHungupCall` finds the recording through the work that has the call now. It runs behind the
 * start of the same recording and can run again. Rejects when the file may still be open or the row is not ended
 */
export async function closeSegmentRecording(
  call: { tenantId: string; callUuid: string; telephonyNodeId: string },
  dependencies: {
    esl: ManagedVoiceEslTransport;
    recordings: Pick<TelephonyRecordingLifecycle, 'endForHungupCall' | 'archiveEndedRecording'>;
    recordingTasks: RecordingTaskQueue;
    eventId(): string;
    now(): string;
    log(message: string, error: unknown): void;
    budgetMs?: number;
  },
): Promise<void> {
  const { esl, recordings, recordingTasks } = dependencies;
  const { tenantId, callUuid, telephonyNodeId } = call;
  const mediaKey = `${callUuid}:media`;
  let expired = false;
  const close = async () => {
    // nobody waits for it any more: the customer may be back with the Agent when its turn comes
    if (expired) throw new Error('RECORDING_CLOSE_TIMEOUT');
    await esl.request(`api uuid_record ${callUuid} stop all`);
    // `stop all` also refuses when nothing is recorded, so the recordings left on the channel are what counts
    const open = await esl.request(`api uuid_buglist ${callUuid}`);
    if (open.includes('session_record')) throw new Error('RECORDING_STILL_OPEN');
    const recording = await recordings.endForHungupCall({
      eventId: dependencies.eventId(),
      type: 'call.hangup',
      tenantId,
      occurredAt: dependencies.now(),
      correlationId: callUuid,
      orderingKey: callUuid,
      payload: { callUuid, vendor: 'freeswitch', telephonyNodeId, caller: '', destination: '' },
    });
    if (!recording) return;
    // not in the order of the call: the recording of the next Agent must not start behind this upload
    void recordingTasks.run(
      `${recording.id}:archive`,
      () => recordings.archiveEndedRecording(tenantId, recording),
      (error) => dependencies.log('recording archive deferred', error),
    );
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        // the row of the recording first (call key): only then is its start in the media queue
        void recordingTasks.run(
          callUuid,
          async () => {
            void recordingTasks.run(mediaKey, () => close().then(resolve), reject);
          },
          reject,
        );
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error('RECORDING_CLOSE_TIMEOUT'));
        }, dependencies.budgetMs ?? closeBudgetMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
