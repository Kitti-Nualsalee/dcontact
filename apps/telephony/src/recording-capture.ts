import {
  findCallInteractionId,
  type PrismaClient,
  withTenantDatabaseTransaction,
} from '@d-contact/db';
import type { FreeSwitchEslCommandClient } from './freeswitch-command-adapter.js';

interface PauseInterval {
  endedAt?: string;
}

/**
 * AM2.4 (#1259): pauses or resumes the recording of a live call and writes down what FreeSWITCH accepted.
 * The state to reach is read from the recording, not from the command, so a command that arrives twice or late
 * cannot undo a newer one. `esl` must reject a command FreeSWITCH did not answer with +OK: the API tells the
 * Agent that the recording is paused only after `captureState` says so.
 */
export class RecordingCapture {
  constructor(
    private readonly database: PrismaClient,
    private readonly esl: FreeSwitchEslCommandClient,
  ) {}

  async apply(
    tenantId: string,
    recordingId: string,
    call: { callUuid: string; telephonyNodeId: string },
  ): Promise<void> {
    const { callUuid } = call;
    const recording = await withTenantDatabaseTransaction(
      this.database,
      tenantId,
      async (transaction) => {
        const interactionId = await findCallInteractionId(transaction, tenantId, call);
        if (!interactionId) return null;
        const row = await transaction.recording.findFirst({
          where: { id: recordingId, tenantId, endedAt: null, interactionId },
          select: { telephonyPath: true, pauseIntervals: true, captureRequest: true },
        });
        if (!row) return null;
        // #1267: the customer waits while two Agents talk. What the Agent asks for now is done when the customer is
        // back (`SegmentRecordings.resume`), so the file never has that part
        const consulting = await transaction.voiceTransfer.findFirst({
          where: { tenantId, fromInteractionId: interactionId, kind: 'CONSULT', endedAt: null },
          select: { id: true },
        });
        return consulting ? null : row;
      },
    );
    if (!recording) return;
    const captureState = pausedByAgent(recording.pauseIntervals) ? 'PAUSED' : 'RECORDING';
    try {
      await this.esl.command(
        `api uuid_record ${callUuid} ${captureState === 'PAUSED' ? 'pause' : 'resume'} ${recording.telephonyPath}`,
      );
    } catch (error) {
      // stays unconfirmed; the Agent sees that and can ask again
      console.error('[telephony] recording control not confirmed', {
        tenantId,
        recordingId,
        captureState,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    await confirmCapture(
      this.database,
      tenantId,
      recordingId,
      recording.captureRequest,
      captureState,
    );
  }
}

/** Whether the Agent asked for a pause that has not ended */
export function pausedByAgent(pauseIntervals: unknown): boolean {
  const last = (pauseIntervals as PauseInterval[]).at(-1);
  return !!last && !last.endedAt;
}

/** Writes down that FreeSWITCH did what the Agent asked for with this request. */
export async function confirmCapture(
  database: PrismaClient,
  tenantId: string,
  recordingId: string,
  captureRequest: number,
  captureState: 'PAUSED' | 'RECORDING',
): Promise<void> {
  await withTenantDatabaseTransaction(database, tenantId, async (transaction) => {
    // only for the request it was read with, and once: a command that arrives twice confirms nothing new
    const { count } = await transaction.recording.updateMany({
      where: {
        id: recordingId,
        tenantId,
        captureRequest,
        captureState: 'PENDING',
      },
      data: { captureState },
    });
    if (count !== 1) return;
    await transaction.recordingAuditEvent.create({
      data: {
        tenantId,
        recordingId,
        action: captureState === 'PAUSED' ? 'PAUSE_CONFIRMED' : 'RESUME_CONFIRMED',
        details: { captureRequest },
      },
    });
  });
}
