/**
 * #1372 6a: the customer an IDENTIFY step of a flow finds (ADR-042 §12 round 6). Shared by the chat flow host (API)
 * and the voice flow host (managed voice runtime).
 *
 * - The customer linked to the work, or else to its conversation, comes first: someone already decided who it is.
 * - Otherwise the identity the work came with: the LINE user of a LINE conversation, or the caller's number of a
 *   call. A number is read the way Customer 360 keeps it (ADR-020): normalized, and only from ACTIVE contact points
 *   of a profile; a retired number or one under review finds no one, and the raw identity rows are not a fallback
 *   (#793 C3 bridge). A sandbox internal number (1xxx) is matched as typed, as click-to-call does.
 *   A web chat has no identity of its own, and a caller who withheld the number has none either: both are not found.
 * - A contact merged into another is read as the one it was merged into. Records that are one customer after
 *   merging count once; a number still kept on two customers, or a customer Customer 360 flags for review
 *   (AMBIGUOUS), finds no one.
 * - It reads only. The work is not linked to the customer: one number may be used by several people, and linking
 *   stays with the Agent in Customer 360 (#1372, assumption 1).
 */
import { C360ContactPointError, normalizeC360Phone } from '@d-contact/contact-points';
import { Prisma } from '@d-contact/db';
import type { FlowCustomer } from '@d-contact/flow-engine';
import { surveyContactKey } from './flow-environment.js';

type Tx = Prisma.TransactionClient;

const SANDBOX_EXTENSION = /^1\d{3}$/;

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
  const linked = interaction.contactId ?? interaction.conversation?.contactId ?? null;
  const conversation = interaction.conversation;
  const candidates = linked
    ? [linked]
    : conversation?.channel === 'LINE'
      ? await lineContacts(tx, tenantId, conversation.externalThreadId)
      : !conversation
        ? await phoneContacts(tx, tenantId, callerOf(interaction.metadata))
        : [];
  const contactId = await oneCustomer(tx, tenantId, candidates);
  if (!contactId) return null;
  const contact = await tx.contact.findFirst({
    where: { tenantId, id: contactId },
    select: { displayName: true, company: true, vip: true },
  });
  if (!contact) return null;
  return {
    name: contact.displayName?.trim() || null,
    company: contact.company?.trim() || null,
    vip: contact.vip,
  };
}

/**
 * #1372 6c the PHONE identity a callback dials: the caller's own number, kept on the one customer the call came
 * from (the same reading as IDENTIFY), and every record of that customer. Null when the caller is not one known
 * customer, withheld the number, or the number is only a contact point without an identity row to dial.
 * The identity must sit on the record the customer is now (the canonical one): a callback, and Contact Governance
 * when it is dialled, then read the customer everyone else reads, not a record merged away.
 */
export async function callerPhoneIdentity(
  tx: Tx,
  tenantId: string,
  interactionId: string,
): Promise<{ identityId: string; contactIds: string[] } | null> {
  const interaction = await tx.interaction.findFirst({
    where: { tenantId, id: interactionId },
    select: { metadata: true, conversationId: true },
  });
  if (!interaction || interaction.conversationId) return null;
  const caller = callerOf(interaction.metadata);
  const customer = await oneCustomer(tx, tenantId, await phoneContacts(tx, tenantId, caller));
  if (!customer || !caller) return null;
  const merged = await tx.c360IdentityHead.findMany({
    where: { tenantId, canonicalContactId: customer },
    select: { contactId: true },
  });
  const contactIds = [...new Set([customer, ...merged.map((head) => head.contactId)])];
  const phones = await tx.contactIdentity.findMany({
    where: { tenantId, type: 'PHONE', contactId: customer },
    select: { id: true, value: true },
    orderBy: { id: 'asc' },
  });
  const wanted = phoneKey(caller);
  const identity = wanted ? phones.find((phone) => phoneKey(phone.value) === wanted) : undefined;
  return identity ? { identityId: identity.id, contactIds } : null;
}

/** one number written two ways reads the same: an internal number as its digits, any other normalized */
function phoneKey(value: string): string | null {
  const digits = value.replace(/[\s()-]/g, '');
  if (SANDBOX_EXTENSION.test(digits)) return digits;
  try {
    const phone = normalizeC360Phone(/^66\d{8,9}$/.test(digits) ? `+${digits}` : digits, 'TH');
    return `${phone.normalizationVersion}:${phone.normalizedValue}`;
  } catch (error) {
    if (error instanceof C360ContactPointError) return null;
    throw error;
  }
}

/** LINE users are kept only as identities: Customer 360 has no contact point of that kind */
async function lineContacts(tx: Tx, tenantId: string, lineUser: string | null): Promise<string[]> {
  if (!lineUser) return [];
  const rows = await tx.contactIdentity.findMany({
    where: { tenantId, type: 'LINE', value: lineUser },
    select: { contactId: true },
  });
  return rows.map((row) => row.contactId);
}

async function phoneContacts(tx: Tx, tenantId: string, caller: string | null): Promise<string[]> {
  if (!caller) return [];
  if (SANDBOX_EXTENSION.test(caller.trim())) {
    const rows = await tx.$queryRaw<{ contact_id: string }[]>`
      SELECT contact_id::text AS contact_id FROM contact_identities
      WHERE tenant_id=${tenantId}::uuid AND type='PHONE' AND regexp_replace(value,'[^0-9]','','g')=${caller.trim()}`;
    return rows.map((row) => row.contact_id);
  }
  let phone;
  try {
    // a caller's number comes as dialled in Thailand (0…) or in full (+66…, 66…)
    phone = normalizeC360Phone(/^66\d{8,9}$/.test(caller) ? `+${caller}` : caller, 'TH');
  } catch (error) {
    if (error instanceof C360ContactPointError) return [];
    throw error;
  }
  const rows = await tx.$queryRaw<{ contact_id: string }[]>`
    SELECT DISTINCT contact_id::text AS contact_id FROM c360_contact_points
    WHERE tenant_id=${tenantId}::uuid AND state='ACTIVE' AND kind='PHONE'
      AND normalization_version=${phone.normalizationVersion} AND normalized_value=${phone.normalizedValue}`;
  return rows.map((row) => row.contact_id);
}

/** the one customer the records stand for once merges are followed, or null */
async function oneCustomer(tx: Tx, tenantId: string, contactIds: string[]): Promise<string | null> {
  if (!contactIds.length) return null;
  const heads = await tx.c360IdentityHead.findMany({
    where: { tenantId, contactId: { in: [...new Set(contactIds)] } },
    select: { contactId: true, canonicalContactId: true },
  });
  const canonicalOf = new Map(heads.map((head) => [head.contactId, head.canonicalContactId]));
  const customers = [...new Set(contactIds.map((id) => canonicalOf.get(id) ?? id))];
  // the same number kept on two customers says nothing about which one is calling
  if (customers.length !== 1) return null;
  const head = await tx.c360IdentityHead.findUnique({
    where: { tenantId_contactId: { tenantId, contactId: customers[0]! } },
    select: { state: true },
  });
  // a record Customer 360 flags for review is not yet anyone the flow may greet or route by
  return head?.state === 'AMBIGUOUS' ? null : customers[0]!;
}

/** one caller, one key: 0812…, 66812… and +66812… are the same number; one that does not parse is kept as dialled */
function surveyPhone(caller: string): string {
  try {
    return normalizeC360Phone(/^66\d{8,9}$/.test(caller) ? `+${caller}` : caller, 'TH')
      .normalizedValue;
  } catch (error) {
    if (error instanceof C360ContactPointError) return caller.trim();
    throw error;
  }
}

function callerOf(metadata: Prisma.JsonValue): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const caller = (metadata as Record<string, unknown>).caller;
  // Telephony's word for a caller who withheld the number
  return typeof caller === 'string' && caller !== 'anonymous' ? caller : null;
}

/**
 * #1372 6g who a SURVEY step asks, as the hash `flow_survey_responses.contact_key` keeps: the customer linked to the
 * work or its conversation, else the caller's number or the chat thread. Null for a caller who withheld the number
 */
export async function surveyKeyOf(
  tx: Tx,
  tenantId: string,
  interactionId: string,
): Promise<string | null> {
  const work = await tx.interaction.findFirst({
    where: { tenantId, id: interactionId },
    select: {
      contactId: true,
      metadata: true,
      conversation: {
        select: { contactId: true, channel: true, channelAccountId: true, externalThreadId: true },
      },
    },
  });
  if (!work) return null;
  const conversation = work.conversation;
  const caller = conversation ? null : callerOf(work.metadata);
  const address = conversation
    ? `${conversation.channel}:${conversation.channelAccountId}:${conversation.externalThreadId}`
    : caller
      ? `VOICE:${surveyPhone(caller)}`
      : null;
  return surveyContactKey(tenantId, {
    contactId: work.contactId ?? conversation?.contactId ?? null,
    address,
  });
}
