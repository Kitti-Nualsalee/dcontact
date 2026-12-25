/**
 * After five minutes in the background Chrome runs the timers of a page once a minute, and a page behind another
 * window counts as background. That breaks what must keep time while nobody looks:
 * - the D-Phone extension tab: the Hub drops a device that is silent for 45 seconds and SIP registers again every 48
 * - the Workspace work session (#1333): a heartbeat every 20 seconds for a lease of 60
 * Chrome does not slow the timers of a worker down, so long timers run on one.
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

/** above any handle the browser gives in the life of a page */
const FIRST_ID = 2 ** 40;

/** Without a worker the page keeps its own timers: slow in the background, but running */
export function installBackgroundTimers(createPort: () => Port, page: Timers = globalThis): void {
  const timers = createBackgroundTimers(createPort, page);
  if (timers) Object.assign(page, timers);
}

/**
 * The same timers without touching the page's own: for code that takes its timers as an argument.
 * `undefined` when no worker starts.
 */
export function createBackgroundTimers(
  createPort: () => Port,
  page: Timers = globalThis,
): Timers | undefined {
  let port: Port;
  try {
    port = createPort();
  } catch {
    return undefined;
  }
  const { setTimeout, clearTimeout, setInterval, clearInterval } = page;
  const waiting = new Map<number, Waiting>();
  let working = true;
  let next = FIRST_ID;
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
    if (!timer) {
      // One of these that already ran or was cleared. The browser reads a handle as 32 bits, so passing it on would
      // clear whatever timer of the page has the low bits as its handle (#1340: the lease heartbeat of an embed)
      if (typeof id === 'number' && id >= FIRST_ID) return;
      return native.call(page, id as never);
    }
    waiting.delete(id as number);
    if (working) port.postMessage({ id: id as number });
    else native.call(page, timer.native as never);
  };
  return {
    setTimeout: start(setTimeout, false),
    setInterval: start(setInterval, true),
    clearTimeout: stop(clearTimeout),
    clearInterval: stop(clearInterval),
  } as Timers;
}
