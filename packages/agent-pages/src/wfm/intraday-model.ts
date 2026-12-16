/** #1278 what the intraday page shows, without CSS so that Node tests can read it */
import type { ForecastChannel, IntradayChannel, IntradayView } from './api.js';

/** the channel the page opens on: voice when the group has it, else the one with the most work forecast */
export function leadingChannel(
  channels: readonly Pick<IntradayChannel, 'channel' | 'forecastDay'>[],
): ForecastChannel | undefined {
  if (channels.some((item) => item.channel === 'VOICE')) return 'VOICE';
  return [...channels].sort((left, right) => right.forecastDay - left.forecastDay)[0]?.channel;
}

const INTERVALS_PER_HOUR = 4;

/**
 * The part of the day worth drawing, `[from, to)` in intervals and cut at whole hours: from the first to the last
 * interval with work, people or the current moment. It is the same for every channel, so the charts line up.
 */
export function shownRange(view: Pick<IntradayView, 'staffing' | 'channels'>): [number, number] {
  const busy = view.staffing.flatMap((slot, index) =>
    slot.phase === 'NOW' ||
    slot.required > 0 ||
    slot.requiredForecast > 0 ||
    slot.planned > 0 ||
    (slot.onFloor ?? 0) > 0 ||
    view.channels.some(
      (channel) =>
        (channel.intervals[index]?.forecast ?? 0) > 0 ||
        (channel.intervals[index]?.actual ?? 0) > 0,
    )
      ? [index]
      : [],
  );
  if (!busy.length) return [0, view.staffing.length];
  return [
    Math.floor(busy[0]! / INTERVALS_PER_HOUR) * INTERVALS_PER_HOUR,
    Math.min(
      view.staffing.length,
      Math.ceil((busy.at(-1)! + 1) / INTERVALS_PER_HOUR) * INTERVALS_PER_HOUR,
    ),
  ];
}

/** the service measures every five minutes; two intervals without a new number means it stopped */
export const MEASURED_BEHIND_MS = 30 * 60_000;

export function measuredBehind(
  view: Pick<IntradayView, 'measuredThrough' | 'serverTime'>,
): boolean {
  return (
    view.measuredThrough !== null &&
    Date.parse(view.serverTime) - Date.parse(view.measuredThrough) > MEASURED_BEHIND_MS
  );
}
