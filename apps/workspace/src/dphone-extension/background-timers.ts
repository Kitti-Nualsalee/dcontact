/**
 * The phone tab is nearly always in the background, and after five minutes there Chrome runs its timers once a minute.
 * The Hub drops a device that is silent for 45 seconds and SIP registers again every 48, so the phone would come and
 * go. Chrome does not slow the timers of a worker down: the long timers of this page run on one.
 */
import type { TimerRequest } from './timer-worker.js';

type Port = {
  postMessage(request: TimerRequest): void;
  onmessage: ((event: MessageEvent<number>) => void) | null;
};
type Timers = Pick<
  typeof globalThis,
  'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'
>;

/** shorter ones belong to the screen, and Chrome is free to slow them down */
const LONG_MS = 1_000;

export function installBackgroundTimers(port: Port, page: Timers = globalThis): void {
  const { setTimeout, clearTimeout, setInterval, clearInterval } = page;
  const waiting = new Map<number, { run(): void; repeat: boolean }>();
  // above any handle the browser gives in the life of a page
  let next = 2 ** 40;
  port.onmessage = ({ data: id }) => {
    const timer = waiting.get(id);
    if (!timer?.repeat) waiting.delete(id);
    timer?.run();
  };
  const start =
    (native: (...args: never[]) => unknown, repeat: boolean) =>
    (handler: unknown, delay?: number, ...args: unknown[]) => {
      if (typeof handler !== 'function' || !(Number(delay) >= LONG_MS))
        return native.call(page, ...([handler, delay, ...args] as never[]));
      const id = next++;
      waiting.set(id, { run: () => void handler(...args), repeat });
      port.postMessage({ id, delay: Number(delay), repeat });
      return id;
    };
  const stop = (native: (id: never) => void) => (id?: unknown) => {
    if (waiting.delete(id as number)) port.postMessage({ id: id as number });
    else native.call(page, id as never);
  };
  Object.assign(page, {
    setTimeout: start(setTimeout, false),
    setInterval: start(setInterval, true),
    clearTimeout: stop(clearTimeout),
    clearInterval: stop(clearInterval),
  });
}
