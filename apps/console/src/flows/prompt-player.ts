/** #1248: plays prompt files in the browser; one thing plays at a time and leaving the page stops it. */
import { useCallback, useEffect, useRef, useState } from 'react';

type Load = () => Promise<Blob>;

export interface PromptPlayer {
  active: { id: string; loading: boolean } | null;
  /** `id` names what is playing; a list plays one file after another, as a call does */
  play(id: string, load: Load | readonly Load[]): Promise<void>;
  stop(): void;
}

export function usePlayer(onFailed: (error: unknown) => void): PromptPlayer {
  const [active, setActive] = useState<PromptPlayer['active']>(null);
  const current = useRef<{ stop(): void } | null>(null);
  const failed = useRef(onFailed);
  failed.current = onFailed;

  const stop = useCallback(() => {
    current.current?.stop();
    current.current = null;
    setActive(null);
  }, []);
  useEffect(
    () => () => {
      current.current?.stop();
      // a file still loading must not start after the page is gone
      current.current = null;
    },
    [],
  );

  const play = useCallback(
    async (id: string, load: Load | readonly Load[]) => {
      stop();
      const loads = typeof load === 'function' ? [load] : load;
      if (loads.length === 0) return;
      const audio = new Audio();
      const urls: string[] = [];
      const session = {
        stop() {
          audio.pause();
          urls.forEach((url) => URL.revokeObjectURL(url));
        },
      };
      current.current = session;
      setActive({ id, loading: true });
      try {
        const blobs = await Promise.all(loads.map((one) => one()));
        if (current.current !== session) return;
        urls.push(...blobs.map((blob) => URL.createObjectURL(blob)));
        let index = 0;
        audio.src = urls[0]!;
        audio.onended = () => {
          if (current.current !== session) return;
          index += 1;
          if (index >= urls.length) return stop();
          audio.src = urls[index]!;
          audio.play().catch((error: unknown) => {
            if (current.current !== session) return;
            stop();
            failed.current(error);
          });
        };
        await audio.play();
        if (current.current === session) setActive({ id, loading: false });
      } catch (error) {
        if (current.current !== session) return;
        stop();
        failed.current(error);
      }
    },
    [stop],
  );
  return { active, play, stop };
}
