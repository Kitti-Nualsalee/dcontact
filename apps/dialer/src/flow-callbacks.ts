/**
 * #1372 6c a callback the caller asks for in a voice flow (ADR-042 §12 round 6)
 *
 * Dialer stays the only writer of `ob_callbacks` (ADR-011): the voice flow host calls this inside its own
 * transaction, so booking and the flow going on by `scheduled` commit together.
 * - The team of the chosen queue dials it from its callback list at once (no Agent of its own), the same way it dials
 *   an agent callback that moved to the team (#1061). It expires 24 hours later.
 * - The number dialled is the caller's own: a PHONE identity of the customer the call came from.
 * - One open callback per customer: when one is already open (booked by an Agent or by an earlier call) the caller
 *   is told it is booked and nothing new is written.
 * - Contact Governance decides at dial time as for every callback (DNC, consent, calling hours); the host checks the
 *   restrictions that stop any contact before telling the caller it is booked.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@d-contact/db';
import {
  AGENT_CALLBACK_EXPIRY_MS,
  numberDialability,
  readExternalDialing,
} from './agent-callbacks.js';

type Tx = Prisma.TransactionClient;

export interface FlowCallbackBooking {
  tenantId: string;
  /** the caller's call: the source work of the callback */
  interactionId: string;
  queueId: string;
  /** a PHONE identity of the customer with the caller's number */
  identityId: string;
  /** every record of the customer (merges followed), to find a callback already open */
  customerContactIds: readonly string[];
  now: Date;
  /** the deployment may dial outside numbers (#1126) */
  externalDialing: boolean;
}

export type FlowCallbackRefusal =
  | 'QUEUE_NOT_USABLE'
  | 'NUMBER_NOT_FOUND'
  | 'NUMBER_NOT_DIALABLE'
  | 'EXTERNAL_DIALING_DISABLED'
  | 'NUMBER_NOT_ALLOWED';

export type FlowCallbackBookingResult =
  { ok: true; callbackId: string; existing: boolean } | { ok: false; reason: FlowCallbackRefusal };

export async function bookFlowCallback(
  tx: Tx,
  input: FlowCallbackBooking,
  id: () => string = randomUUID,
): Promise<FlowCallbackBookingResult> {
  const { tenantId } = input;
  // the team of an active managed voice queue dials it
  const [queue] = await tx.$queryRaw<{ team_id: string }[]>(Prisma.sql`
    SELECT q.team_id::text AS team_id FROM queues q
      JOIN voice_managed_queue_policies p ON p.tenant_id = q.tenant_id AND p.queue_id = q.id
     WHERE q.tenant_id = ${tenantId}::uuid AND q.id = ${input.queueId}::uuid AND q.is_active
       AND q.team_id IS NOT NULL`);
  if (!queue) return { ok: false, reason: 'QUEUE_NOT_USABLE' };

  const identity = await tx.contactIdentity.findFirst({
    where: { tenantId, id: input.identityId, type: 'PHONE' },
    select: { contactId: true, value: true },
  });
  if (!identity) return { ok: false, reason: 'NUMBER_NOT_FOUND' };
  const dialable = numberDialability(
    identity.value,
    await readExternalDialing(tx, tenantId, input.externalDialing),
  );
  if ('reason' in dialable) return { ok: false, reason: dialable.reason };

  const contacts = [...new Set([identity.contactId, ...input.customerContactIds])].sort();
  // the lock agent callbacks take per record; every record of the customer, in one order
  for (const contactId of contacts)
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dc:v1:agent-callback:${tenantId}:${contactId}`}, 0))`,
    );
  const open = await tx.obCallback.findFirst({
    where: {
      tenantId,
      contactId: { in: contacts },
      origin: { in: ['AGENT', 'FLOW'] },
      state: { in: ['SCHEDULED', 'ORIGINATING'] },
    },
    select: { id: true },
  });
  if (open) return { ok: true, callbackId: open.id, existing: true };

  const callbackId = id();
  await tx.obCallback.create({
    data: {
      id: callbackId,
      tenantId,
      // dialing reads the number from the record that keeps it
      contactId: identity.contactId,
      queueId: input.queueId,
      agentId: null,
      requestedFor: input.now,
      expiresAt: new Date(input.now.getTime() + AGENT_CALLBACK_EXPIRY_MS),
      state: 'SCHEDULED',
      version: 1,
      sourceOwnerTeamId: queue.team_id,
      targetOwnerTeamId: queue.team_id,
      origin: 'FLOW',
      sourceInteractionId: input.interactionId,
      identityId: input.identityId,
    },
  });
  await tx.obCallbackEvent.create({
    data: {
      id: id(),
      tenantId,
      callbackId,
      kind: 'SCHEDULED',
      reasonCode: 'CALLER_REQUESTED',
      requestedFor: input.now,
      interactionId: input.interactionId,
    },
  });
  return { ok: true, callbackId, existing: false };
}
