/**
 * #1331 removes personal data from what a flow sends to an outside participant (ADR-042 §10, plan §5.9).
 *
 * Pattern based, like the first tier of Zoom's virtual agent redaction: it catches the usual written
 * forms, not every way a person may write a number. Each kind is replaced with a marker the participant
 * can understand ("[PHONE]"), so a bot can still ask for it again or hand the chat over.
 */
export const REDACT_KINDS = ['PHONE', 'EMAIL', 'NATIONAL_ID', 'CARD'] as const;
export type RedactKind = (typeof REDACT_KINDS)[number];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// digits may be grouped with spaces, dots or dashes, or spaced one by one
/** 13 digits, written plain or as 1-2345-67890-12-3 */
const NATIONAL_ID = /(?<!\d)\d(?:[ .-]?\d){12}(?!\d)/g;
/** 13-19 digits in groups, checked with Luhn so an order number is not taken for a card */
const CARD = /(?<!\d)\d(?:[ .-]?\d){12,18}(?!\d)/g;
/** Thai numbers (0X..., +66...) and other international numbers with a plus; 9-15 digits */
const PHONE = /(?<![\d+])\+?\(?\d(?:[ .()-]{0,2}\d){8,14}(?!\d)/g;
/** Thai digits are read as the digits they are, so digits U+0E50..U+0E59 are caught like ASCII ones */
const THAI_DIGITS = /[\u0e50-\u0e59]/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

export function redactText(text: string, kinds: readonly string[]): string {
  const digits = kinds.some((kind) => kind !== 'EMAIL');
  let result = digits
    ? text.replace(THAI_DIGITS, (digit) => String(digit.charCodeAt(0) - 0x0e50))
    : text;
  if (kinds.includes('EMAIL')) result = result.replace(EMAIL, '[EMAIL]');
  if (kinds.includes('CARD'))
    result = result.replace(CARD, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 13 && luhn(digits) ? '[CARD]' : match;
    });
  if (kinds.includes('NATIONAL_ID')) result = result.replace(NATIONAL_ID, '[NATIONAL_ID]');
  if (kinds.includes('PHONE'))
    result = result.replace(PHONE, (match) => {
      const digits = match.replace(/\D/g, '');
      // a phone number has 9-15 digits; shorter numbers (amounts, codes) are left alone
      return digits.length >= 9 && digits.length <= 15 ? '[PHONE]' : match;
    });
  return result;
}

/** Applies `redactText` to every string value; other values pass unchanged. */
export function redactValues<T extends string | number | boolean | null>(
  values: Readonly<Record<string, T>>,
  kinds: readonly string[],
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(values))
    out[key] = (typeof value === 'string' ? redactText(value, kinds) : value) as T;
  return out;
}
