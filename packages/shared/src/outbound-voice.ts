/**
 * #1126/#1129: which outside numbers a tenant may dial and present, shared by the Dialer (what Workspace may dial),
 * Telephony (checked again before originate) and the Platform API (what the operator may save).
 *
 * - an outside number is a Thai national number (`0` + 8-9 digits) or E.164 with `+`
 * - a Thai national number counts as country code 66
 * - international networks and premium/shared-cost ranges are never dialable, whatever the tenant allows
 */

/** a Thai national number or E.164 with `+`; the same shape as `voice_managed_calls_callback_destination` */
export const OUTBOUND_EXTERNAL_NUMBER = /^(?:0[1-9][0-9]{7,8}|\+[1-9][0-9]{7,14})$/;

/** country code a tenant gets when the operator sets nothing else */
export const DEFAULT_OUTBOUND_COUNTRY_CODES: readonly string[] = ['66'];

/**
 * E.164 ranges that are not a country: international freephone/shared cost (800, 808), Inmarsat (870),
 * reserved (878), global satellite and international networks (881-883), telecom for disaster relief (888),
 * international premium rate (979) and trial services (991)
 */
export const BLOCKED_OUTBOUND_PREFIXES: readonly string[] = [
  '800',
  '808',
  '870',
  '878',
  '881',
  '882',
  '883',
  '888',
  '979',
  '991',
];

export const MAX_OUTBOUND_COUNTRY_CODES = 20;

export type OutboundNumberDecision =
  | 'ALLOWED'
  /** not an outside number at all (malformed, or an internal number) */
  | 'INVALID'
  | 'COUNTRY_NOT_ALLOWED'
  | 'BLOCKED_NETWORK';

/** a country calling code an operator may allow: 1-3 digits, not the start of a blocked range */
export function isAllowableCountryCode(code: string): boolean {
  return (
    /^[1-9][0-9]{0,2}$/.test(code) &&
    !BLOCKED_OUTBOUND_PREFIXES.some((blocked) => blocked.startsWith(code))
  );
}

/** a caller ID a tenant may present: an outside number of an allowed shape, never an internal `1xxx` */
export function isOutboundCallerId(value: string): boolean {
  return OUTBOUND_EXTERNAL_NUMBER.test(value);
}

/** whether a normalized number may be dialled by a tenant that allows these country codes */
export function outboundNumberDecision(
  number: string,
  allowedCountryCodes: readonly string[],
): OutboundNumberDecision {
  if (!OUTBOUND_EXTERNAL_NUMBER.test(number)) return 'INVALID';
  if (number.startsWith('0'))
    return allowedCountryCodes.includes('66') ? 'ALLOWED' : 'COUNTRY_NOT_ALLOWED';
  const digits = number.slice(1);
  if (BLOCKED_OUTBOUND_PREFIXES.some((prefix) => digits.startsWith(prefix)))
    return 'BLOCKED_NETWORK';
  // E.164 country codes are prefix-free, so a plain prefix match finds the country
  return allowedCountryCodes.some((code) => isAllowableCountryCode(code) && digits.startsWith(code))
    ? 'ALLOWED'
    : 'COUNTRY_NOT_ALLOWED';
}
