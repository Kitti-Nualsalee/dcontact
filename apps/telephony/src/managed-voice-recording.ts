import {
  findCallInteractionId,
  type PrismaClient,
  withTenantDatabaseTransaction,
} from '@d-contact/db';
import type { KafkaEventEnvelope } from '@d-contact/kafka';
import type { TelephonyCallEvent } from '@d-contact/shared';
import type { ManagedVoiceEslTransport } from './managed-voice-adapter.js';
import { normalizeFreeSwitchEvent, type FreeSwitchEvent } from './freeswitch-normalizer.js';
import { normalizeManagedVoiceEvent } from './managed-voice-events.js';
import type { TelephonyRecordingLifecycle } from './recording-lifecycle.js';
import { confirmCapture, pausedByAgent } from './recording-capture.js';
import { publishTelephonyCallEvent, type RecordingTaskQueue } from './telephony-event-publisher.js';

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
const recordingBudgetMs = 2_000;
/** A file that did not go on after a consult is tried again behind the call, for about two minutes */
const resumeRetriesMs = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 60_000];

export interface SegmentCall {
  tenantId: string;
  callUuid: string;
  telephonyNodeId: string;
}

export interface SegmentRecordingDependencies {
  database: PrismaClient;
  esl: ManagedVoiceEslTransport;
  recordings: Pick<
    TelephonyRecordingLifecycle,
    'beginForAnsweredCall' | 'endForHungupCall' | 'archiveEndedRecording'
  >;
  recordingTasks: RecordingTaskQueue;
  eventId(): string;
  now(): string;
  log(message: string, error: unknown): void;
  budgetMs?: number;
  resumeRetriesMs?: readonly number[];
}

/**
 * #1267: the recording of each Agent of a call that is transferred. `pause` and `close` reject when the file may still
 * be written, and then the transfer waits; every step can run again.
 */
export class SegmentRecordings {
  constructor(private readonly dependencies: SegmentRecordingDependencies) {}

  /**
   * Ends the recording of the Agent who has the call, while the customer waits and before the Router ends that work.
   * With `endedWork`, the recording of work that is over already: the next Agent may be recorded by then.
   */
  async close(call: SegmentCall, endedWork?: string): Promise<void> {
    const { esl, recordings, recordingTasks } = this.dependencies;
    const { tenantId, callUuid } = call;
    await this.inOrder(callUuid, async () => {
      if (endedWork) {
        const row = await this.open(call, endedWork);
        if (!row) return;
        await esl.request(`api uuid_record ${callUuid} stop ${row.telephonyPath}`);
        if ((await this.openFiles(callUuid)).includes(row.telephonyPath))
          throw new Error('RECORDING_STILL_OPEN');
      } else {
        await esl.request(`api uuid_record ${callUuid} stop all`);
        // `stop all` also refuses when nothing is recorded, so the recordings left on the channel are what counts
        if (await this.openFiles(callUuid)) throw new Error('RECORDING_STILL_OPEN');
      }
      const recording = await recordings.endForHungupCall(
        this.envelope(call, 'call.hangup'),
        endedWork,
      );
      if (!recording) return;
      // not in the order of the call: the recording of the next Agent must not start behind this upload
      void recordingTasks.run(
        `${recording.id}:archive`,
        () => recordings.archiveEndedRecording(tenantId, recording),
        (error) => this.dependencies.log('recording archive deferred', error),
      );
    });
  }

  /** Before the customer waits during a consult (ADR-043): the same file goes on when the customer comes back. */
  async pause(call: SegmentCall): Promise<void> {
    await this.inOrder(call.callUuid, async () => {
      const row = await this.open(call);
      if (!row) return;
      const reply = await this.dependencies.esl.request(
        `api uuid_record ${call.callUuid} pause ${row.telephonyPath}`,
      );
      // it refuses a file it does not write; then there is nothing to pause
      if (
        !reply.startsWith('+OK') &&
        (await this.openFiles(call.callUuid)).includes(row.telephonyPath)
      )
        throw new Error('RECORDING_NOT_PAUSED');
      await this.audit(call.tenantId, row.id, 'PAUSE_CONFIRMED');
    });
  }

  /**
   * The customer is with the first Agent again. The file goes on, unless that Agent had paused it. Never rejects: the
   * two are talking, and a recording that cannot go on must not take them apart. It is tried again meanwhile
   */
  async resume(call: SegmentCall, attempt = 0): Promise<void> {
    const { database, esl, log } = this.dependencies;
    try {
      let missing = false;
      // most calls never had a consult: those do not wait for the start of their recording
      if (!(await this.consulted(call))) return;
      await this.inOrder(call.callUuid, async () => {
        const row = await this.open(call);
        missing = !row;
        if (!row) return;
        // the customer waits again: the end of that consult sees to the file
        if (attempt && !(await this.pausedForConsult(call.tenantId, row.id))) return;
        if (!pausedByAgent(row.pauseIntervals)) {
          const command = `api uuid_record ${call.callUuid} resume ${row.telephonyPath}`;
          const reply = await esl.request(command);
          if (!reply.startsWith('+OK') && !(await esl.request(command)).startsWith('+OK'))
            throw new Error('RECORDING_NOT_RESUMED');
          await this.audit(call.tenantId, row.id, 'RESUME_CONFIRMED');
        }
        // what the Agent asked for while the customer waited
        await confirmCapture(
          database,
          call.tenantId,
          row.id,
          row.captureRequest,
          pausedByAgent(row.pauseIntervals) ? 'PAUSED' : 'RECORDING',
        );
      });
      // the Agent asked before the recording had started: it starts now, unless there was one
      if (missing) await this.start(call);
    } catch (error) {
      log(`recording of ${call.callUuid} did not go on after a consult`, error);
      const delay = (this.dependencies.resumeRetriesMs ?? resumeRetriesMs)[attempt];
      if (delay !== undefined) setTimeout(() => void this.resume(call, attempt + 1), delay).unref();
    }
  }

  /** The second Agent has the customer and the work: a file of their own. */
  async start(call: SegmentCall): Promise<void> {
    const { recordings, recordingTasks, log } = this.dependencies;
    await publishTelephonyCallEvent(this.envelope(call, 'call.answered'), {
      recordings,
      recordingTasks,
      publish: async () => {},
      log,
    });
  }

  private openFiles(callUuid: string): Promise<string> {
    return this.dependencies.esl
      .request(`api uuid_buglist ${callUuid}`)
      .then((list) => (list.includes('session_record') ? list : ''));
  }

  /** The recording FreeSWITCH may still write, of the work that has the call or of `work` */
  private open(call: SegmentCall, work?: string) {
    const { tenantId } = call;
    return withTenantDatabaseTransaction(
      this.dependencies.database,
      tenantId,
      async (transaction) => {
        const interactionId = work ?? (await findCallInteractionId(transaction, tenantId, call));
        if (!interactionId) return null;
        return transaction.recording.findFirst({
          where: { tenantId, interactionId, endedAt: null },
          select: { id: true, telephonyPath: true, pauseIntervals: true, captureRequest: true },
        });
      },
    );
  }

  /** Whether the Agent who has the call asked another Agent about it */
  private consulted(call: SegmentCall): Promise<boolean> {
    const { tenantId } = call;
    return withTenantDatabaseTransaction(
      this.dependencies.database,
      tenantId,
      async (transaction) => {
        const fromInteractionId = await findCallInteractionId(transaction, tenantId, call);
        return (
          !!fromInteractionId &&
          !!(await transaction.voiceTransfer.findFirst({
            where: { tenantId, fromInteractionId, kind: 'CONSULT' },
            select: { id: true },
          }))
        );
      },
    );
  }

  /** Whether the last thing done to the file was the pause for a consult, and that consult is over */
  private pausedForConsult(tenantId: string, recordingId: string): Promise<boolean> {
    return withTenantDatabaseTransaction(
      this.dependencies.database,
      tenantId,
      async (transaction) => {
        const { interactionId } = await transaction.recording.findFirstOrThrow({
          where: { tenantId, id: recordingId },
          select: { interactionId: true },
        });
        const waiting = await transaction.voiceTransfer.findFirst({
          where: {
            tenantId,
            fromInteractionId: interactionId,
            kind: 'CONSULT',
            endedAt: null,
            status: { not: 'RETURNING' },
          },
          select: { id: true },
        });
        if (waiting) return false;
        const last = await transaction.recordingAuditEvent.findFirst({
          where: { tenantId, recordingId, details: { equals: { by: 'CONSULT' } } },
          orderBy: { createdAt: 'desc' },
          select: { action: true },
        });
        return last?.action === 'PAUSE_CONFIRMED';
      },
    );
  }

  /** `by` tells this pause from one the Agent asked for, which has an actor and an interval on the recording */
  private async audit(
    tenantId: string,
    recordingId: string,
    action: 'PAUSE_CONFIRMED' | 'RESUME_CONFIRMED',
  ) {
    await withTenantDatabaseTransaction(this.dependencies.database, tenantId, (transaction) =>
      transaction.recordingAuditEvent.create({
        data: { tenantId, recordingId, action, details: { by: 'CONSULT' } },
      }),
    );
  }

  private envelope(
    { tenantId, callUuid, telephonyNodeId }: SegmentCall,
    type: 'call.answered' | 'call.hangup',
  ): KafkaEventEnvelope<TelephonyCallEvent> {
    return {
      eventId: this.dependencies.eventId(),
      type,
      tenantId,
      occurredAt: this.dependencies.now(),
      correlationId: callUuid,
      orderingKey: callUuid,
      payload: { callUuid, vendor: 'freeswitch', telephonyNodeId, caller: '', destination: '' },
    };
  }

  /** Runs behind the start of the same recording; given up after the budget. */
  private async inOrder(callUuid: string, work: () => Promise<void>): Promise<void> {
    const { recordingTasks } = this.dependencies;
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const run = async () => {
      // nobody waits for it any more: the customer may be back with the Agent when its turn comes
      if (expired) throw new Error('RECORDING_CLOSE_TIMEOUT');
      await work();
    };
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          // the row of the recording first (call key): only then is its start in the media queue
          void recordingTasks.run(
            callUuid,
            async () => {
              void recordingTasks.run(`${callUuid}:media`, () => run().then(resolve), reject);
            },
            reject,
          );
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(new Error('RECORDING_CLOSE_TIMEOUT'));
          }, this.dependencies.budgetMs ?? recordingBudgetMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
