/**
 * #1372 6a: the customer an IDENTIFY step of a flow finds (ADR-042 §12 round 6). Shared by the chat flow host (API)
 * and the voice flow host (managed voice runtime).
 *
 * - The customer linked to the work, or else to its conversation, comes first: someone already decided who it is.
 * - Otherwise the identity the work came with: the LINE user of a LINE conversation, or the caller's number of a
 *   call (as typed by people: 0812345678 and +66812345678 are the same number). A web chat has no identity of its
 *   own, and a caller who withheld the number has none either: both are not found.
 * - A contact merged into another is read as the one it was merged into.
 * - It reads only. The work is not linked to the customer: one number may be used by several people, and linking
 *   stays with the Agent in Customer 360 (#1372, assumption 1).
 */
import type { Prisma } from '@d-contact/db';
import type { FlowCustomer } from '@d-contact/flow-engine';

type Tx = Prisma.TransactionClient;

export async function loadFlowCustomer(
  tx: Tx,
  tenantId: string,
  interactionId: string,
): Promise<FlowCustomer | null> {
  const interaction = await tx.interaction.findFirst({
    where: { tenantId, id: interactionId },
    select: {
      contactId: true,
      metadata: true,
      conversation: { select: { contactId: true, channel: true, externalThreadId: true } },
    },
  });
  if (!interaction) return null;
  let contactId = interaction.contactId ?? interaction.conversation?.contactId ?? null;
  if (!contactId) {
    const conversation = interaction.conversation;
    const identities =
      conversation?.channel === 'LINE'
        ? [{ type: 'LINE' as const, value: conversation.externalThreadId }]
        : !conversation
          ? phoneForms(callerOf(interaction.metadata)).map((value) => ({
              type: 'PHONE' as const,
              value,
            }))
          : [];
    if (!identities.length) return null;
    const found = await tx.contactIdentity.findMany({
      where: { tenantId, OR: identities },
      select: { contactId: true },
    });
    const contacts = [...new Set(found.map((row) => row.contactId))];
    // the same number kept on two customers says nothing about which one is calling
    if (contacts.length !== 1) return null;
    contactId = contacts[0]!;
  }
  const head = await tx.c360IdentityHead.findUnique({
    where: { tenantId_contactId: { tenantId, contactId } },
    select: { canonicalContactId: true },
  });
  const contact = await tx.contact.findFirst({
    where: { tenantId, id: head?.canonicalContactId ?? contactId },
    select: { displayName: true, company: true, vip: true },
  });
  if (!contact) return null;
  return {
    name: contact.displayName?.trim() || null,
    company: contact.company?.trim() || null,
    vip: contact.vip,
  };
}

function callerOf(metadata: Prisma.JsonValue): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const caller = (metadata as Record<string, unknown>).caller;
  // Telephony's word for a caller who withheld the number
  return typeof caller === 'string' && caller !== 'anonymous' ? caller : null;
}

/** the forms a Thai number is kept in: local (0…) and international (+66…); others as they came */
export function phoneForms(caller: string | null): string[] {
  if (!caller) return [];
  const digits = caller.replace(/[^0-9]/g, '');
  if (digits.length < 3 || digits.length > 16) return [];
  const forms = new Set([caller.startsWith('+') ? `+${digits}` : digits]);
  if (/^0[1-9][0-9]{7,8}$/.test(digits)) forms.add(`+66${digits.slice(1)}`);
  if (/^66[1-9][0-9]{7,8}$/.test(digits)) {
    forms.add(`+${digits}`);
    forms.add(`0${digits.slice(2)}`);
  }
  return [...forms];
}
