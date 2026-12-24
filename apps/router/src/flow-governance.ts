/**
 * #1331 / #1365 whether Contact Governance restricts the customer of a work item from automated handling
 * (ADR-042 §10). Shared by the chat flow host (API) and the voice flow host (managed voice runtime).
 *
 * - A read, not `authorizeAndReserve`: the customer started the conversation, so there is no contact to reserve,
 *   no consent to require and nothing to log as an outbound decision.
 * - It looks at the contact linked to the work, or else to its conversation. A chat has one only once Customer 360
 *   linked it (in practice a LINE conversation linked before); a voice call in a flow has none yet. Without a
 *   contact only the restrictions on the whole tenant apply (owner, 23 Dec 2026, #1365).
 *   A contact merged into another is checked with the one it was merged into, and with the ones merged into it.
 * - Used before a bot session or turn and before an API step sends the customer's variables out.
 * - The match follows the governance service for a contact without a known identity: a restriction on this contact
 *   or the whole tenant, not scoped to one identity, on any channel or this one, any purpose or SERVICE.
 * - Kinds counted: those about processing (CONSENT_REVOKED, OBJECTION, REGULATORY) and INBOUND_SAFETY, which sends
 *   the customer to a person rather than a bot. DNC is left out: ADR-027 §8 keeps outbound do-not-call off
 *   conversations the customer starts. A SERVICE consent for this channel that was withdrawn also counts.
 */
import type { Prisma } from '@d-contact/db';

type Tx = Prisma.TransactionClient;

const AUTOMATION_PURPOSE = 'SERVICE';
const COUNTED = ['CONSENT_REVOKED', 'OBJECTION', 'REGULATORY', 'INBOUND_SAFETY'] as const;

export type AutomationChannel = 'WEBCHAT' | 'LINE' | 'FACEBOOK' | 'WHATSAPP' | 'VOICE';

export async function automationRestricted(
  tx: Tx,
  tenantId: string,
  interactionId: string,
  channel: AutomationChannel,
  now: Date,
): Promise<boolean> {
  const contactIds = await customerContacts(tx, tenantId, interactionId);
  const restriction = await tx.cgRestriction.findFirst({
    where: {
      tenantId,
      type: { in: [...COUNTED] },
      identityId: null,
      startsAt: { lte: now },
      AND: [
        contactIds.length
          ? { OR: [{ contactId: null }, { contactId: { in: contactIds } }] }
          : { contactId: null },
        { OR: [{ channel: null }, { channel }] },
        { OR: [{ purpose: null }, { purpose: AUTOMATION_PURPOSE }] },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    select: { id: true },
  });
  if (restriction) return true;
  for (const contactId of contactIds) {
    const consent = await tx.cgConsent.findFirst({
      where: { tenantId, contactId, identityId: null, purpose: AUTOMATION_PURPOSE, channel },
      orderBy: { createdAt: 'desc' },
      select: { status: true },
    });
    if (consent?.status === 'REVOKED') return true;
  }
  return false;
}

/**
 * #1372 6c whether a callback the caller asks for would be stopped anyway: a restriction on contacting this customer
 * (or the whole tenant) by voice for service, do-not-call included, or a withdrawn SERVICE consent for voice. The
 * full decision (consent, calling hours) is Contact Governance's at dial time; this keeps the flow from telling a
 * caller a callback is booked that no one may dial.
 */
export async function callbackRestricted(
  tx: Tx,
  tenantId: string,
  contactIds: readonly string[],
  identityId: string,
  now: Date,
): Promise<boolean> {
  const restriction = await tx.cgRestriction.findFirst({
    where: {
      tenantId,
      // INBOUND_SAFETY sends a caller to a person rather than a bot; it does not forbid calling back
      type: { in: ['CONSENT_REVOKED', 'OBJECTION', 'REGULATORY', 'DNC'] },
      startsAt: { lte: now },
      AND: [
        { OR: [{ contactId: null }, { contactId: { in: [...contactIds] } }] },
        // a restriction on another number of the customer does not stop calling this one
        { OR: [{ identityId: null }, { identityId }] },
        { OR: [{ channel: null }, { channel: 'VOICE' }] },
        { OR: [{ purpose: null }, { purpose: AUTOMATION_PURPOSE }] },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    select: { id: true },
  });
  if (restriction) return true;
  for (const contactId of contactIds) {
    const consent = await tx.cgConsent.findFirst({
      where: {
        tenantId,
        contactId,
        OR: [{ identityId: null }, { identityId }],
        purpose: AUTOMATION_PURPOSE,
        channel: 'VOICE',
      },
      orderBy: { createdAt: 'desc' },
      select: { status: true },
    });
    if (consent?.status === 'REVOKED') return true;
  }
  return false;
}

/**
 * The contacts the customer is known as: the one linked to the work or its conversation (a LINE conversation keeps
 * it when the work did not take it over), the one it was merged into (Customer 360 identity head) and the ones
 * merged into it.
 */
async function customerContacts(
  tx: Tx,
  tenantId: string,
  interactionId: string,
): Promise<string[]> {
  const interaction = await tx.interaction.findFirst({
    where: { tenantId, id: interactionId },
    select: { contactId: true, conversation: { select: { contactId: true } } },
  });
  const contactId = interaction?.contactId ?? interaction?.conversation?.contactId;
  if (!contactId) return [];
  const head = await tx.c360IdentityHead.findUnique({
    where: { tenantId_contactId: { tenantId, contactId } },
    select: { canonicalContactId: true },
  });
  // the contacts merged into this one keep their own restrictions and consents (one hop: a merge re-points the
  // chain, so a canonical contact is always active)
  const merged = await tx.c360IdentityHead.findMany({
    where: { tenantId, canonicalContactId: contactId, state: { not: 'ACTIVE' } },
    select: { contactId: true },
  });
  return [
    ...new Set([
      contactId,
      ...(head ? [head.canonicalContactId] : []),
      ...merged.map((row) => row.contactId),
    ]),
  ];
}
