/** When a callback may be made (#1115): the server takes at least one minute and at most 30 days ahead. */
const MINUTE = 60_000;
const MIN_LEAD_MS = MINUTE;
export const MAX_AHEAD_MS = 30 * 24 * 60 * MINUTE;

export type SlotProblem = 'tooSoon' | 'tooFar';

export function slotProblem(at: Date, now: Date): SlotProblem | undefined {
  const ahead = at.getTime() - now.getTime();
  if (ahead < MIN_LEAD_MS) return 'tooSoon';
  if (ahead > MAX_AHEAD_MS) return 'tooFar';
  return undefined;
}

/** `minutes` from now, rounded up to the next five minutes so the clock reads well */
export function slotIn(minutes: number, now: Date): Date {
  return new Date(Math.ceil((now.getTime() + minutes * MINUTE) / (5 * MINUTE)) * 5 * MINUTE);
}

/** tomorrow at 09:00 on this phone's clock */
export function tomorrowMorning(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0);
}

/** the time a reschedule starts from: the current one, or soon when that has passed */
export function rescheduleFrom(requestedFor: string, now: Date): Date {
  return new Date(Math.max(Date.parse(requestedFor), slotIn(15, now).getTime()));
}

/** the day of one, the clock of the other */
export function withClock(day: Date, clock: Date): Date {
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    clock.getHours(),
    clock.getMinutes(),
  );
}
