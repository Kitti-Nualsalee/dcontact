/**
 * #1372 6d the call a voice flow hands to an outside number (TRANSFER step), as the router keeps it.
 *
 * The step runs in parts on the line: the prompt plays (token `<step>.xfer`), the number is dialled over the tenant's
 * outside route with the tenant's caller ID while the caller hears ringing, and once it answers the caller is joined
 * to it. Telephony confirms the join (`transfer.joined`); only then does the flow end as TRANSFERRED. A number that
 * does not answer, is busy or may not be called ends the step by `failed`, and the caller is still the flow's.
 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@d-contact/db';

type Tx = Prisma.TransactionClient;

/** Suffix of the token of the prompt; the engine's own tokens never end like this. */
export const TRANSFER_PROMPT_SUFFIX = '.xfer';
/** an outside leg that neither answered nor ended within its ring time and this is given up (a lost originate) */
export const TRANSFER_RING_GRACE_MS = 5_000;
/** a leg that answered but whose join was never confirmed is given up after this */
export const TRANSFER_JOIN_GRACE_MS = 10_000;
/** how long an unconfirmed join is asked about before the step gives up on it (without hanging up); inside the 30 s the wait has past the ring */
export const TRANSFER_JOIN_GIVE_UP_MS = 25_000;

export type TransferState = 'PROMPTING' | 'DIALING' | 'ANSWERED' | 'JOINED' | 'FAILED';

export interface TransferRow {
  id: string;
  state: TransferState;
  number: string;
  ringSec: number;
  legUuid: string | null;
  dialedAt: Date | null;
  answeredAt: Date | null;
}

/** Notes the transfer of the step of `token`, at its prompt or, with no prompt, ready to be dialled. */
export async function openTransfer(
  tx: Tx,
  tenantId: string,
  input: { interactionId: string; token: string; number: string; ringSec: number },
): Promise<string> {
  const id = randomUUID();
  await tx.$executeRaw`
    INSERT INTO voice_flow_transfers (id,tenant_id,interaction_id,token,number,ring_sec,state)
    VALUES (${id}::uuid,${tenantId}::uuid,${input.interactionId}::uuid,${input.token},${input.number},
      ${input.ringSec},'PROMPTING')`;
  return id;
}

/** The transfer of the step of `token` that is still under way, locked. */
export async function openTransferOf(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  token: string,
): Promise<TransferRow | null> {
  const [row] = await tx.$queryRaw<TransferRow[]>`
    SELECT id,state,number,ring_sec AS "ringSec",leg_uuid AS "legUuid",dialed_at AS "dialedAt",
      answered_at AS "answeredAt"
    FROM voice_flow_transfers
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid AND token=${token}
      AND state IN ('PROMPTING','DIALING','ANSWERED')
    FOR UPDATE`;
  return row ?? null;
}

/** The number is about to be dialled: the leg gets its uuid. */
export async function dialTransfer(
  tx: Tx,
  tenantId: string,
  id: string,
  now: Date,
): Promise<string> {
  const legUuid = randomUUID();
  await tx.$executeRaw`
    UPDATE voice_flow_transfers SET state='DIALING',leg_uuid=${legUuid}::uuid,dialed_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid AND state='PROMPTING'`;
  return legUuid;
}

export async function answerTransfer(tx: Tx, tenantId: string, id: string, now: Date) {
  await tx.$executeRaw`
    UPDATE voice_flow_transfers SET state='ANSWERED',answered_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid AND state='DIALING'`;
}

export async function joinTransfer(tx: Tx, tenantId: string, id: string, now: Date) {
  await tx.$executeRaw`
    UPDATE voice_flow_transfers SET state='JOINED',ended_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid AND state='ANSWERED'`;
}

export async function failTransfer(
  tx: Tx,
  tenantId: string,
  id: string,
  reason: string,
  now: Date,
) {
  await tx.$executeRaw`
    UPDATE voice_flow_transfers SET state='FAILED',reason=${reason.slice(0, 40)},ended_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid AND state IN ('PROMPTING','DIALING','ANSWERED')`;
}

/**
 * The call ended or the run was dropped: what was still under way fails. Returns the outside legs that were
 * ringing or answered, for a caller who stays on the line (a call that ended takes its legs with it).
 */
export async function failOpenTransfers(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  reason: string,
  now: Date,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ legUuid: string | null }[]>`
    UPDATE voice_flow_transfers SET state='FAILED',reason=${reason},ended_at=${now}
    WHERE tenant_id=${tenantId}::uuid AND interaction_id=${interactionId}::uuid
      AND state IN ('PROMPTING','DIALING','ANSWERED')
    RETURNING leg_uuid::text AS "legUuid"`;
  return rows.flatMap((row) => (row.legUuid ? [row.legUuid] : []));
}
