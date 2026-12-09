/**
 * ADR-040: Phone (#1112) authorizes a destination by its number, not by a Contact/CIF.
 *
 * Gates, in order:
 * 1. shape and country — `outboundNumberDecision` against the tenant's allowed country codes (#1129)
 * 2. the number resolves to zero, one or many contacts/identities in the tenant (done by the caller)
 * 3. hard restriction — DNC, OBJECTION or REGULATORY on any resolved contact or identity blocks
 * 4. otherwise ALLOW, also when the number resolves to nobody
 *
 * Phone is not customer work: no consent, purpose, preference, quiet hours or frequency gate, no REVIEW
 * and no DEFER. `overridable` does not apply (Phone has no maker-checker step).
 */
import type { ContactPolicyTraceEntry } from '@d-contact/cxa-contracts';
import type { OutboundNumberDecision } from '@d-contact/shared';

export const PHONE_DIRECT_PURPOSE = 'PHONE_DIRECT';
export const PHONE_DIRECT_SOURCE = 'PHONE';

/** restriction types that stop a Phone call; CONSENT_REVOKED and INBOUND_SAFETY are customer-work gates */
export const PHONE_HARD_RESTRICTION_TYPES = ['DNC', 'OBJECTION', 'REGULATORY'] as const;
export type PhoneHardRestrictionType = (typeof PHONE_HARD_RESTRICTION_TYPES)[number];

export const PHONE_REASON = {
  ALLOWED: 'PHONE_ALLOWED',
  NUMBER_NOT_RESOLVED: 'NUMBER_NOT_RESOLVED',
  INVALID_NUMBER: 'INVALID_NUMBER',
  COUNTRY_NOT_ALLOWED: 'COUNTRY_NOT_ALLOWED',
  BLOCKED_NETWORK: 'BLOCKED_NETWORK',
} as const;

export interface PhoneNumberRestriction {
  type: string;
  reasonCode: string;
}

export interface PhoneNumberFacts {
  policyVersion: number;
  numberDecision: OutboundNumberDecision;
  /** how many distinct contacts the number resolved to in the tenant */
  resolvedContacts: number;
  /** active restrictions for VOICE on any resolved contact or identity */
  restrictions: readonly PhoneNumberRestriction[];
}

export interface PhoneNumberPolicyResult {
  decision: 'ALLOW' | 'BLOCK';
  reasonCode: string;
  policyVersion: number;
  trace: ContactPolicyTraceEntry[];
}

const NUMBER_REASON: Record<Exclude<OutboundNumberDecision, 'ALLOWED'>, string> = {
  INVALID: PHONE_REASON.INVALID_NUMBER,
  COUNTRY_NOT_ALLOWED: PHONE_REASON.COUNTRY_NOT_ALLOWED,
  BLOCKED_NETWORK: PHONE_REASON.BLOCKED_NETWORK,
};

export function isPhoneHardRestriction(type: string): type is PhoneHardRestrictionType {
  return (PHONE_HARD_RESTRICTION_TYPES as readonly string[]).includes(type);
}

export function evaluatePhoneNumberPolicy(facts: PhoneNumberFacts): PhoneNumberPolicyResult {
  const { policyVersion } = facts;
  if (facts.numberDecision !== 'ALLOWED') {
    const reasonCode = NUMBER_REASON[facts.numberDecision];
    return {
      decision: 'BLOCK',
      reasonCode,
      policyVersion,
      trace: [{ gate: 'MODULE_RULE', outcome: 'BLOCK', reasonCode }],
    };
  }

  const trace: ContactPolicyTraceEntry[] = [
    { gate: 'MODULE_RULE', outcome: 'PASS' },
    facts.resolvedContacts === 0
      ? { gate: 'IDENTITY', outcome: 'PASS', reasonCode: PHONE_REASON.NUMBER_NOT_RESOLVED }
      : { gate: 'IDENTITY', outcome: 'PASS' },
  ];

  // stable order so the same facts always give the same reason code
  const hard = facts.restrictions
    .filter((restriction) => isPhoneHardRestriction(restriction.type))
    .map((restriction) => restriction.reasonCode)
    .sort();
  if (hard.length > 0) {
    trace.push({ gate: 'HARD_RESTRICTION', outcome: 'BLOCK', reasonCode: hard[0] });
    return { decision: 'BLOCK', reasonCode: hard[0], policyVersion, trace };
  }

  trace.push({ gate: 'HARD_RESTRICTION', outcome: 'PASS' });
  return { decision: 'ALLOW', reasonCode: PHONE_REASON.ALLOWED, policyVersion, trace };
}
