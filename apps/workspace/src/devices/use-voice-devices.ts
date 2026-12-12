import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceDeviceApi, VoiceDeviceList } from './device-api.js';

const POLL_MS = 10_000;

/**
 * #1158 U3: the Agent's devices for the start page and the shell's softphone row. Polls like the device panel
 * and re-reads when the Hub says the devices changed (`revision`) or the lease changes.
 * `undefined` = not loaded yet, `null` = the deployment has the Device Hub off.
 */
export function useVoiceDevices(
  api: VoiceDeviceApi | undefined,
  enabled: boolean,
  revision: number,
  leaseId: string | undefined,
): {
  list: VoiceDeviceList | null | undefined;
  loadFailed: boolean;
  refresh: () => Promise<VoiceDeviceList | null | undefined>;
} {
  const [list, setList] = useState<VoiceDeviceList | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!api || !enabled) return undefined;
    const current = ++generation.current;
    try {
      const next = await api.list();
      if (current === generation.current) {
        setList(next);
        setLoadFailed(false);
      }
      return next;
    } catch {
      // keep the last list on screen
      if (current === generation.current) setLoadFailed(true);
      return undefined;
    }
  }, [api, enabled]);

  useEffect(() => {
    void refresh();
  }, [refresh, revision, leaseId]);

  useEffect(() => {
    if (!api || !enabled) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [api, enabled, refresh]);

  return { list, loadFailed, refresh };
}
