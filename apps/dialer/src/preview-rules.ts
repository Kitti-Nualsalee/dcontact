/**
 * #1086 — the pure rules of preview dialing: what a campaign may look like, whether its calling window is open,
 * and what an attempt's result does to a record. No database here.
 */

export const PREVIEW_PURPOSES = ['SERVICE', 'COLLECTION', 'MARKETING'] as const;
export type PreviewPurpose = (typeof PREVIEW_PURPOSES)[number];

export type PreviewCampaignStatus = 'DRAFT' | 'RUNNING' | 'PAUSED' | 'COMPLETED';
export type PreviewRecordStatus =
  'READY' | 'HELD' | 'DIALING' | 'CONNECTED' | 'DONE' | 'EXHAUSTED' | 'SUPPRESSED';

/** a record on an Agent's screen is given back after this long without a call */
export const PREVIEW_HOLD_MS = 15 * 60_000;
export const PREVIEW_NAME_MAX = 80;
export const PREVIEW_ADD_MAX = 500;
/** a skipped record comes back after the campaign's gap, but never sooner than this */
export const PREVIEW_SKIP_MIN_MS = 5 * 60_000;
/** voice wrap-up dispositions after which the customer is called again (the rest close the record) */
export const RETRY_DISPOSITIONS: ReadonlySet<string> = new Set([
  'CALLBACK_REQUESTED',
  'FOLLOW_UP_REQUIRED',
]);
export const SKIP_REASONS = ['NOT_NOW', 'WRONG_TIME', 'NEEDS_INFO', 'OTHER'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface CampaignSettings {
  name: string;
  purpose: PreviewPurpose;
  windowDays: number[];
  windowFrom: string;
  windowTo: string;
  timezone: string;
  maxAttempts: number;
  minGapMinutes: number;
}

export class PreviewRuleError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_INPUT: ${field}`);
    this.name = 'PreviewRuleError';
  }
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || /^[+-]/.test(value)) return false;
  if (value !== 'UTC' && !value.includes('/')) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Reads the settings of a campaign as sent; every field is required. */
export function parseSettings(input: Record<string, unknown>): CampaignSettings {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > PREVIEW_NAME_MAX) throw new PreviewRuleError('name');
  if (!PREVIEW_PURPOSES.includes(input.purpose as PreviewPurpose))
    throw new PreviewRuleError('purpose');
  const days = input.windowDays;
  if (
    !Array.isArray(days) ||
    days.length < 1 ||
    days.length > 7 ||
    days.some((day) => !Number.isInteger(day) || day < 1 || day > 7) ||
    new Set(days).size !== days.length
  )
    throw new PreviewRuleError('windowDays');
  if (typeof input.windowFrom !== 'string' || !TIME.test(input.windowFrom))
    throw new PreviewRuleError('windowFrom');
  if (
    typeof input.windowTo !== 'string' ||
    !TIME.test(input.windowTo) ||
    input.windowTo <= input.windowFrom
  )
    throw new PreviewRuleError('windowTo');
  if (!isIanaTimezone(input.timezone)) throw new PreviewRuleError('timezone');
  const whole = (value: unknown, field: string, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      throw new PreviewRuleError(field);
    return value;
  };
  return {
    name,
    purpose: input.purpose as PreviewPurpose,
    windowDays: [...(days as number[])].sort((left, right) => left - right),
    windowFrom: input.windowFrom,
    windowTo: input.windowTo,
    timezone: input.timezone,
    maxAttempts: whole(input.maxAttempts, 'maxAttempts', 1, 10),
    minGapMinutes: whole(input.minGapMinutes, 'minGapMinutes', 5, 10_080),
  };
}

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** ISO weekday and `HH:MM` the zone shows at an instant */
export function localClock(timeZone: string, at: Date): { weekday: number; time: string } {
  const parts: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at))
    parts[part.type] = part.value;
  return { weekday: WEEKDAY[parts.weekday!] ?? 0, time: `${parts.hour}:${parts.minute}` };
}

/** The calling window is open: an allowed weekday, from `windowFrom` up to (not including) `windowTo`. */
export function windowOpen(
  campaign: Pick<CampaignSettings, 'windowDays' | 'windowFrom' | 'windowTo' | 'timezone'>,
  at: Date,
): boolean {
  const clock = localClock(campaign.timezone, at);
  return (
    campaign.windowDays.includes(clock.weekday) &&
    clock.time >= campaign.windowFrom &&
    clock.time < campaign.windowTo
  );
}

/** Which status changes a campaign allows. A finished campaign stays finished. */
export function canMoveCampaign(from: PreviewCampaignStatus, to: PreviewCampaignStatus): boolean {
  if (from === to) return false;
  if (from === 'COMPLETED') return false;
  if (to === 'DRAFT') return false;
  if (to === 'PAUSED') return from === 'RUNNING';
  return true;
}

export type AttemptEnd =
  | { kind: 'NOT_CONNECTED' }
  | { kind: 'CONNECTED_WRAPPED'; disposition: string }
  | { kind: 'SKIPPED'; reason: SkipReason };

/**
 * What happens to a record after an attempt or a skip:
 * - an answered call wrapped up with a disposition that asks for another contact is tried again, else done
 * - an unanswered call is tried again until the campaign's attempts run out
 * - a skip comes back after the gap and does not use up an attempt
 */
export function afterAttempt(
  end: AttemptEnd,
  record: { attempts: number },
  campaign: Pick<CampaignSettings, 'maxAttempts' | 'minGapMinutes'>,
  now: Date,
): { status: 'READY' | 'DONE' | 'EXHAUSTED'; nextAttemptAt: Date | null } {
  const gapMs = campaign.minGapMinutes * 60_000;
  if (end.kind === 'SKIPPED')
    return {
      status: 'READY',
      nextAttemptAt: new Date(now.getTime() + Math.max(gapMs, PREVIEW_SKIP_MIN_MS)),
    };
  if (end.kind === 'CONNECTED_WRAPPED' && !RETRY_DISPOSITIONS.has(end.disposition))
    return { status: 'DONE', nextAttemptAt: null };
  if (record.attempts >= campaign.maxAttempts) return { status: 'EXHAUSTED', nextAttemptAt: null };
  return { status: 'READY', nextAttemptAt: new Date(now.getTime() + gapMs) };
}

/** a dial the voice runtime has not confirmed after this long is given back (as for callbacks) */
export const PREVIEW_DIAL_STALE_MS = 5 * 60_000;
