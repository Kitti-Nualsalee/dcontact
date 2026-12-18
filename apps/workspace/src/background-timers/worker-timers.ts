import { createBackgroundTimers } from './background-timers.js';

type Timers = NonNullable<ReturnType<typeof createBackgroundTimers>>;
let shared: Timers | null | undefined;

/**
 * One timer worker for the page, started on first use. `undefined` where workers do not run (tests, an old
 * browser): callers then keep the page's own timers.
 */
export function workerTimers(): Timers | undefined {
  if (shared === undefined)
    shared =
      typeof Worker === 'function'
        ? (createBackgroundTimers(
            () => new Worker(new URL('./timer-worker.ts', import.meta.url), { type: 'module' }),
          ) ?? null)
        : null;
  return shared ?? undefined;
}
