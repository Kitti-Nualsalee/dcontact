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
/**
 * A run of digits grouped with spaces, dots, dashes or brackets, or spaced one by one; Thai digits
 * (U+0E50..U+0E59) count as the digits they are. One run may hold more than one number
 * ("081 234 5678 081 234 5679"), so it is split at its separators before anything is named.
 */
const RUN = /(?<![0-9\u0e50-\u0e59+])\+?\(?[0-9\u0e50-\u0e59](?:[ .()-]{0,2}[0-9\u0e50-\u0e59])*/g;
const GROUP = /[0-9\u0e50-\u0e59]+/g;
/** the longest number any kind takes (a card): a longer stretch is never one number */
const LONGEST = 19;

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

const ascii = (text: string) =>
  text.replace(/[\u0e50-\u0e59]/g, (digit) => String(digit.charCodeAt(0) - 0x0e50));

/**
 * What one number is, in the order a match is trusted: a card passes Luhn (so an order number is not
 * taken for one), a national id has 13 digits, a phone number 9-15 (Thai 0X..., +66..., other
 * international numbers). Shorter numbers (amounts, codes) are nobody's.
 */
function kindOf(digits: string, kinds: ReadonlySet<string>): RedactKind | null {
  const n = digits.length;
  if (kinds.has('CARD') && n >= 13 && n <= LONGEST && luhn(digits)) return 'CARD';
  if (kinds.has('NATIONAL_ID') && n === 13) return 'NATIONAL_ID';
  if (kinds.has('PHONE') && n >= 9 && n <= 15) return 'PHONE';
  return null;
}

/**
 * Splits a run into numbers so that as few digits as possible are left unmasked; a group that is no
 * number on its own is left as written. Groups are bounded by `LONGEST`, so this stays linear.
 */
function redactRun(run: string, kinds: ReadonlySet<string>): string {
  const groups = [...run.matchAll(GROUP)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    digits: ascii(match[0]),
  }));
  const count = groups.length;
  // left[i]: fewest unmasked digits from group i on; next[i]: where the piece starting at i ends
  const left = new Array<number>(count + 1).fill(0);
  const next = new Array<{ to: number; kind: RedactKind | null }>(count);
  for (let i = count - 1; i >= 0; i -= 1) {
    let best = groups[i]!.digits.length + left[i + 1]!;
    next[i] = { to: i + 1, kind: null };
    let digits = '';
    for (let j = i; j < count && digits.length + groups[j]!.digits.length <= LONGEST; j += 1) {
      digits += groups[j]!.digits;
      const kind = kindOf(digits, kinds);
      // the longer piece wins a tie: one number written in groups is one number
      if (kind && left[j + 1]! <= best) {
        best = left[j + 1]!;
        next[i] = { to: j + 1, kind };
      }
    }
    left[i] = best;
  }
  let out = '';
  let at = 0;
  for (let i = 0; i < count;) {
    const piece = next[i]!;
    // a mark covers the piece and a sign or bracket written before its first group
    const from = i === 0 ? 0 : groups[i]!.start;
    out += run.slice(at, from);
    out += piece.kind ? `[${piece.kind}]` : run.slice(from, groups[piece.to - 1]!.end);
    at = groups[piece.to - 1]!.end;
    i = piece.to;
  }
  return out + run.slice(at);
}

export function redactText(text: string, kinds: readonly string[]): string {
  const wanted = new Set(kinds);
  let result = wanted.has('EMAIL') ? text.replace(EMAIL, '[EMAIL]') : text;
  if (wanted.has('PHONE') || wanted.has('NATIONAL_ID') || wanted.has('CARD'))
    result = result.replace(RUN, (run) => redactRun(run, wanted));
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
