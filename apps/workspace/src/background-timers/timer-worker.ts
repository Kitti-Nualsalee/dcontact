/** The clock of background-timers.ts */
export type TimerRequest = { id: number; delay: number; repeat: boolean } | { id: number };

const running = new Map<number, ReturnType<typeof setTimeout>>();

self.onmessage = ({ data }: MessageEvent<TimerRequest>) => {
  clearTimeout(running.get(data.id));
  running.delete(data.id);
  if (!('delay' in data)) return;
  const { id, delay, repeat } = data;
  const fire = () => {
    if (!repeat) running.delete(id);
    self.postMessage(id);
  };
  running.set(id, repeat ? setInterval(fire, delay) : setTimeout(fire, delay));
};
