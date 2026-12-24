/**
 * #1372 6c the message a caller leaves in a voice flow (VOICEMAIL step), as the router keeps it.
 *
 * The step runs in three parts on the line: the prompt and a tone play (token `<step>.vm`), FreeSWITCH records the
 * caller (uuid_record, up to maxSec), and the recording ends with `#`, the time limit or the caller hanging up.
 * A kept message travels with a callback (origin FLOW) for the team of the queue; Telephony uploads the file.
 * ADR-042 §11 records nothing while a call is in its flow: a message the caller chose to leave is the one exception.
 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@d-contact/db';

type Tx = Prisma.TransactionClient;

/** Suffix of the token of the prompt and tone; the engine's own tokens never end like this. */
export const VOICEMAIL_PROMPT_SUFFIX = '.vm';
/** Suffix of the token the runtime answers with when the recording could not be started. */
export const VOICEMAIL_RECORD_SUFFIX = '.vmrec';
/** A message shorter than this holds nothing an Agent could call back about. */
export const VOICEMAIL_MIN_SEC = 2;

export type VoicemailState = 'PROMPTING' | 'RECORDING' | 'KEPT' | 'DISCARDED';

export interface VoicemailRow {
  id: string;
  state: VoicemailState;
  token: string;
  queueId: string;
  startedAt: Date | null;
}

/** Where the file is written, relative to the recordings directory FreeSWITCH and Telephony share. */
export function voicemailPath(tenantId: string, voicemailId: string): string {
  return `${tenantId}/voicemails/${voicemailId}.wav`;
}

export function voicemailStorageKey(tenantId: string, voicemailId: string): string {
  return `voicemails/${tenantId}/${voicemailId}.wav`;
}

/** Notes a message about to be recorded for the step of `token`; null when the call has no line of this runtime. */
export async function openVoicemail(
  tx: Tx,
  tenantId: string,
  input: { interactionId: string; token: string; queueId: string },
): Promise<string | null> {
  const [call] = await tx.$queryRaw<{ telephonyNodeId: string }[]>`
    SELECT telephony_node_id AS "telephonyNodeId" FROM voice_managed_calls
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${input.interactionId}::uuid LIMIT 1`;
  if (!call) return null;
  const id = randomUUID();
  await tx.$executeRaw`
    INSERT INTO voice_voicemails (id,tenant_id,interaction_id,queue_id,telephony_node_id,telephony_path,storage_key,
      state,token)
    VALUES (${id}::uuid,${tenantId}::uuid,${input.interactionId}::uuid,${input.queueId}::uuid,${call.telephonyNodeId},
      ${voicemailPath(tenantId, id)},${voicemailStorageKey(tenantId, id)},'PROMPTING',${input.token})`;
  return id;
}

/** The message of the step of `token` that is still being prompted or recorded. */
export async function openVoicemailOf(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  token: string,
): Promise<VoicemailRow | null> {
  const [row] = await tx.$queryRaw<VoicemailRow[]>`
    SELECT id,state,token,queue_id AS "queueId",started_at AS "startedAt" FROM voice_voicemails
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid AND token=${token}
      AND state IN ('PROMPTING','RECORDING')
    FOR UPDATE`;
  return row ?? null;
}

export async function startVoicemailRecording(
  tx: Tx,
  tenantId: string,
  voicemailId: string,
  now: Date,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE voice_voicemails SET state='RECORDING',started_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND id=${voicemailId}::uuid AND state='PROMPTING'`;
}

/** How long the caller spoke, at most `maxSec` (FreeSWITCH stops the recording there). */
export function voicemailDuration(row: VoicemailRow, now: Date, maxSec: number): number {
  if (!row.startedAt) return 0;
  const seconds = Math.round((now.getTime() - row.startedAt.getTime()) / 1_000);
  return Math.max(0, Math.min(maxSec, seconds));
}

export async function keepVoicemail(
  tx: Tx,
  tenantId: string,
  input: { voicemailId: string; callbackId: string; durationSec: number; now: Date },
): Promise<void> {
  await tx.$executeRaw`
    UPDATE voice_voicemails SET state='KEPT',callback_id=${input.callbackId}::uuid,ended_at=${input.now},
      duration_sec=${input.durationSec}
    WHERE tenant_id=${tenantId}::uuid AND id=${input.voicemailId}::uuid AND state='RECORDING'`;
}

/** Drops a message that will not be kept: Telephony never uploads it and nobody can play it. */
export async function discardVoicemail(
  tx: Tx,
  tenantId: string,
  voicemailId: string,
  now: Date,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE voice_voicemails SET state='DISCARDED',ended_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND id=${voicemailId}::uuid AND state IN ('PROMPTING','RECORDING')`;
}

/** A run that ends without the engine (flows off, a broken step) drops the message it was taking. */
export async function discardOpenVoicemails(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  now: Date,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE voice_voicemails SET state='DISCARDED',ended_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid
      AND state IN ('PROMPTING','RECORDING')`;
}
