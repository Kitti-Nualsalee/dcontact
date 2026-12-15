import { type PrismaClient, withTenantDatabaseTransaction } from '@d-contact/db';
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

  async apply(tenantId: string, recordingId: string, callUuid: string): Promise<void> {
    const recording = await withTenantDatabaseTransaction(this.database, tenantId, (transaction) =>
      transaction.recording.findFirst({
        where: { id: recordingId, tenantId, endedAt: null, interaction: { externalId: callUuid } },
        select: { telephonyPath: true, pauseIntervals: true },
      }),
    );
    if (!recording) return;
    const last = (recording.pauseIntervals as PauseInterval[]).at(-1);
    const captureState = last && !last.endedAt ? 'PAUSED' : 'RECORDING';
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
    await withTenantDatabaseTransaction(this.database, tenantId, (transaction) =>
      transaction.recording.updateMany({
        where: { id: recordingId, tenantId },
        data: { captureState },
      }),
    );
  }
}
