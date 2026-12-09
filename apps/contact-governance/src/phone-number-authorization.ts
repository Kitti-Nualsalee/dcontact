/**
 * ADR-040: Contact Governance authorizes a Phone (#1112) destination by its number.
 *
 * - the tenant and the actor come from a trusted service context, never from the request body
 * - the raw number is never stored: the decision log keeps an HMAC per tenant in `input_hash`
 * - `clientRequestId` makes the decision idempotent per actor: the same request gets the same decision,
 *   a different number under the same request ID is a conflict
 * - an ALLOW decision is valid for `PHONE_DECISION_TTL_MS`; Telephony refuses a Phone call without one
 */
import { createHmac, randomUUID } from 'node:crypto';
import { Prisma, withTenantDatabaseTransaction, type PrismaClient } from '@d-contact/db';
import { C360ContactPointError, normalizeC360Phone } from '@d-contact/contact-points';
import { DEFAULT_OUTBOUND_COUNTRY_CODES, outboundNumberDecision } from '@d-contact/shared';
import {
  PHONE_DIRECT_PURPOSE,
  PHONE_DIRECT_SOURCE,
  PHONE_HARD_RESTRICTION_TYPES,
  evaluatePhoneNumberPolicy,
} from './phone-number-policy.js';

export const PHONE_POLICY_VERSION = 1;
export const PHONE_DECISION_TTL_MS = 60_000;
export const OUTBOUND_VOICE_NOT_ENABLED = 'OUTBOUND_VOICE_NOT_ENABLED';

const CLIENT_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export class PhoneRequestConflictError extends Error {
  constructor() {
    super('PHONE_REQUEST_CONFLICT');
    this.name = 'PhoneRequestConflictError';
  }
}

export interface PhoneAuthorizationActor {
  tenantId: string;
  /** the authenticated user (token subject) */
  userId: string;
}

export interface PhoneAuthorizationInput {
  /** a Thai national number (`0...`) or E.164 (`+...`), already stripped of separators */
  number: string;
  clientRequestId: string;
}

export interface PhoneAuthorization {
  decisionId: string;
  decision: 'ALLOW' | 'BLOCK';
  /** the internal reason; the caller maps it to what the user may see (ADR-040 section 3) */
  reasonCode: string;
  decidedAt: Date;
  expiresAt: Date;
  /** the canonical E.164 that was authorized; null when the number is not a valid phone number */
  destination: string | null;
}

/**
 * The HMAC kept in `cg_decision_logs.input_hash` for a Phone decision (ADR-040 section 3). Telephony computes the
 * same value to check that a call dials the number that was authorized; keep both in step (test vector in
 * phone-number-authorization.test.ts and apps/telephony/src/phone-call-dispatcher.test.ts)
 */
export function phoneNumberHash(key: string, tenantId: string, number: string): string {
  return createHmac('sha256', key).update(`${tenantId}:${number}`).digest('hex');
}

/**
 * The canonical E.164 of a dialled number, parsed the same way Customer 360 stores contact points, so a
 * trunk zero (`+660812345678`) or any other spelling of a customer's number finds that customer. A Thai
 * national number (`0...`) is parsed as TH. Null when the number is not a valid phone number.
 */
export function canonicalPhoneNumber(number: string): string | null {
  try {
    return normalizeC360Phone(number, number.startsWith('0') ? 'TH' : null).normalizedValue;
  } catch (error) {
    if (error instanceof C360ContactPointError) return null;
    throw error;
  }
}

/** the forms a canonical number may be stored in as a legacy identity: E.164, without `+`, Thai national */
export function phoneLookupForms(e164: string): string[] {
  const forms = new Set([e164, e164.slice(1)]);
  if (e164.startsWith('+66')) forms.add(`0${e164.slice(3)}`);
  return [...forms];
}

export class PhoneNumberAuthorizationService {
  private readonly now: () => Date;
  private readonly id: () => string;

  constructor(
    private readonly database: PrismaClient,
    private readonly options: {
      /** secret for the number HMAC; at least 32 bytes */
      numberHashKey: string;
      now?: () => Date;
      id?: () => string;
    },
  ) {
    if (Buffer.byteLength(options.numberHashKey, 'utf8') < 32)
      throw new Error('PHONE_NUMBER_HASH_KEY_TOO_SHORT');
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? randomUUID;
  }

  async authorize(
    actor: PhoneAuthorizationActor,
    input: PhoneAuthorizationInput,
  ): Promise<PhoneAuthorization> {
    if (!CLIENT_REQUEST_ID.test(input.clientRequestId)) throw new Error('PHONE_REQUEST_ID_INVALID');
    const e164 = canonicalPhoneNumber(input.number);
    const actionKey = `phone:${actor.userId}:${input.clientRequestId}`;
    const inputHash = this.numberHash(actor.tenantId, e164 ?? input.number);

    return withTenantDatabaseTransaction(this.database, actor.tenantId, async (transaction) => {
      await transaction.$queryRaw(
        Prisma.sql`SELECT 1 AS acquired FROM pg_advisory_xact_lock(hashtext(${`action:${actor.tenantId}:${actionKey}`}))`,
      );
      const existing = await transaction.cgDecisionLog.findFirst({
        where: { tenantId: actor.tenantId, actionKey },
        orderBy: { decidedAt: 'desc' },
        select: { id: true, inputHash: true, decision: true, reasonCode: true, decidedAt: true },
      });
      if (existing) {
        if (existing.inputHash !== inputHash) throw new PhoneRequestConflictError();
        return toAuthorization(existing, e164);
      }

      const now = this.now();
      const [settings] = await transaction.$queryRaw<
        { enabled: boolean; allowed_country_codes: string[] }[]
      >(Prisma.sql`
        SELECT enabled, allowed_country_codes FROM tenant_outbound_voice_settings
        WHERE tenant_id = ${actor.tenantId}::uuid`);

      let result;
      let identityId: string | undefined;
      if (!settings?.enabled) {
        result = {
          decision: 'BLOCK' as const,
          reasonCode: OUTBOUND_VOICE_NOT_ENABLED,
          policyVersion: PHONE_POLICY_VERSION,
          trace: [
            {
              gate: 'MODULE_RULE' as const,
              outcome: 'BLOCK' as const,
              reasonCode: OUTBOUND_VOICE_NOT_ENABLED,
            },
          ],
        };
      } else {
        const numberDecision = e164
          ? outboundNumberDecision(
              e164,
              settings.allowed_country_codes ?? DEFAULT_OUTBOUND_COUNTRY_CODES,
            )
          : 'INVALID';
        let resolvedContacts = 0;
        let restrictions: { type: string; reasonCode: string }[] = [];
        if (e164 && numberDecision === 'ALLOWED') {
          const identities = await transaction.contactIdentity.findMany({
            where: {
              tenantId: actor.tenantId,
              type: 'PHONE',
              value: { in: phoneLookupForms(e164) },
            },
            select: { id: true, contactId: true },
          });
          const points = await transaction.c360ContactPoint.findMany({
            where: {
              tenantId: actor.tenantId,
              kind: 'PHONE',
              normalizedValue: e164,
              // only ACTIVE points carry a normalized value (REVIEW_REQUIRED has none)
              state: 'ACTIVE',
            },
            select: { contactId: true, sourceIdentityId: true },
          });
          const contactIds = [...new Set([...identities, ...points].map((row) => row.contactId))];
          const identityIds = [
            ...new Set([
              ...identities.map((row) => row.id),
              ...points.flatMap((row) => (row.sourceIdentityId ? [row.sourceIdentityId] : [])),
            ]),
          ];
          resolvedContacts = contactIds.length;
          if (identityIds.length === 1) identityId = identityIds[0];
          // every purpose: a DNC set for one purpose still stops a call Phone cannot classify. A row with
          // neither contact nor identity applies to the whole tenant, as in authorizeAndReserve
          restrictions = await transaction.cgRestriction.findMany({
            where: {
              tenantId: actor.tenantId,
              type: { in: [...PHONE_HARD_RESTRICTION_TYPES] },
              startsAt: { lte: now },
              AND: [
                {
                  OR: [
                    { contactId: null, identityId: null },
                    ...(contactIds.length ? [{ contactId: { in: contactIds } }] : []),
                    ...(identityIds.length ? [{ identityId: { in: identityIds } }] : []),
                  ],
                },
                { OR: [{ channel: null }, { channel: 'VOICE' }] },
                { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
              ],
            },
            select: { type: true, reasonCode: true },
          });
        }
        result = evaluatePhoneNumberPolicy({
          policyVersion: PHONE_POLICY_VERSION,
          numberDecision,
          resolvedContacts,
          restrictions,
        });
      }

      const created = await transaction.cgDecisionLog.create({
        data: {
          id: this.id(),
          tenantId: actor.tenantId,
          identityId,
          channel: 'VOICE',
          purpose: PHONE_DIRECT_PURPOSE,
          source: PHONE_DIRECT_SOURCE,
          sourceId: input.clientRequestId,
          actionKey,
          inputHash,
          decision: result.decision,
          reasonCode: result.reasonCode,
          policyVersion: result.policyVersion,
          gate: result.trace.at(-1)?.gate ?? 'MODULE_RULE',
          trace: result.trace as unknown as Prisma.InputJsonValue,
          decidedAt: now,
        },
        select: { id: true, inputHash: true, decision: true, reasonCode: true, decidedAt: true },
      });
      return toAuthorization(created, e164);
    });
  }

  /**
   * The voice side's check before originate: the decision exists in this tenant, was made for Phone by this
   * user, allows the call, is not expired and was made for this very number (the HMAC matches).
   * Single use per call is the voice command's job (next step of #1112).
   */
  async verify(
    actor: PhoneAuthorizationActor,
    decisionId: string,
    number: string,
  ): Promise<'VALID' | 'NOT_FOUND' | 'NOT_ALLOWED' | 'EXPIRED' | 'NUMBER_MISMATCH'> {
    const { tenantId } = actor;
    const e164 = canonicalPhoneNumber(number);
    if (!e164) return 'NUMBER_MISMATCH';
    const expected = this.numberHash(tenantId, e164);
    const row = await withTenantDatabaseTransaction(this.database, tenantId, (transaction) =>
      transaction.cgDecisionLog.findFirst({
        where: {
          tenantId,
          id: decisionId,
          purpose: PHONE_DIRECT_PURPOSE,
          source: PHONE_DIRECT_SOURCE,
          actionKey: { startsWith: `phone:${actor.userId}:` },
        },
        select: { decision: true, decidedAt: true, inputHash: true },
      }),
    );
    if (!row) return 'NOT_FOUND';
    if (row.decision !== 'ALLOW') return 'NOT_ALLOWED';
    if (this.now().getTime() - row.decidedAt.getTime() > PHONE_DECISION_TTL_MS) return 'EXPIRED';
    if (row.inputHash !== expected) return 'NUMBER_MISMATCH';
    return 'VALID';
  }

  private numberHash(tenantId: string, number: string): string {
    return phoneNumberHash(this.options.numberHashKey, tenantId, number);
  }
}

function toAuthorization(
  row: {
    id: string;
    decision: string;
    reasonCode: string;
    decidedAt: Date;
  },
  destination: string | null,
): PhoneAuthorization {
  return {
    decisionId: row.id,
    decision: row.decision === 'ALLOW' ? 'ALLOW' : 'BLOCK',
    reasonCode: row.reasonCode,
    decidedAt: row.decidedAt,
    expiresAt: new Date(row.decidedAt.getTime() + PHONE_DECISION_TTL_MS),
    destination,
  };
}
