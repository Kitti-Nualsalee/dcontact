/**
 * The phone tab is nearly always in the background, and after five minutes there Chrome runs its timers once a minute.
 * The Hub drops a device that is silent for 45 seconds and SIP registers again every 48, so the phone would come and
 * go. Chrome does not slow the timers of a worker down: the long timers of this page run on one.
 */
import type { TimerRequest } from './timer-worker.js';

type Port = {
  postMessage(request: TimerRequest): void;
  onmessage: ((event: MessageEvent<number>) => void) | null;
  onerror: ((event: ErrorEvent) => unknown) | null;
};
type Timers = Pick<
  typeof globalThis,
  'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'
>;
type Waiting = {
  run(): void;
  delay: number;
  repeat: boolean;
  /** the timer of the page, once the worker is gone */
  native?: ReturnType<typeof setTimeout>;
};

/** shorter ones belong to the screen, and Chrome is free to slow them down */
const LONG_MS = 1_000;

/** Without a worker the page keeps its own timers: slow in the background, but running */
export function installBackgroundTimers(createPort: () => Port, page: Timers = globalThis): void {
  let port: Port;
  try {
    port = createPort();
  } catch {
    return;
  }
  const { setTimeout, clearTimeout, setInterval, clearInterval } = page;
  const waiting = new Map<number, Waiting>();
  let working = true;
  // above any handle the browser gives in the life of a page
  let next = 2 ** 40;
  const fire = (id: number) => {
    const timer = waiting.get(id);
    if (!timer?.repeat) waiting.delete(id);
    timer?.run();
  };
  const arm = (id: number, timer: Waiting) => {
    const { delay, repeat } = timer;
    if (working) port.postMessage({ id, delay, repeat });
    else
      timer.native = (repeat ? setInterval : setTimeout).call(page, () => fire(id), delay) as never;
  };
  port.onmessage = ({ data: id }) => {
    if (working) fire(id);
  };
  port.onerror = () => {
    if (!working) return;
    working = false;
    for (const [id, timer] of waiting) arm(id, timer);
  };
  const start =
    (native: (...args: never[]) => unknown, repeat: boolean) =>
    (handler: unknown, delay?: number, ...args: unknown[]) => {
      if (typeof handler !== 'function' || !(Number(delay) >= LONG_MS))
        return native.call(page, ...([handler, delay, ...args] as never[]));
      const id = next++;
      const timer = { run: () => void handler(...args), delay: Number(delay), repeat };
      waiting.set(id, timer);
      arm(id, timer);
      return id;
    };
  const stop = (native: (id: never) => void) => (id?: unknown) => {
    const timer = waiting.get(id as number);
    if (!timer) return native.call(page, id as never);
    waiting.delete(id as number);
    if (working) port.postMessage({ id: id as number });
    else native.call(page, timer.native as never);
  };
  Object.assign(page, {
    setTimeout: start(setTimeout, false),
    setInterval: start(setInterval, true),
    clearTimeout: stop(clearTimeout),
    clearInterval: stop(clearInterval),
  });
}
