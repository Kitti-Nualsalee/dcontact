import { useEffect, useState } from 'react';
import {
  askDeviceHub,
  phoneControlModeFor,
  type WorkspacePhoneControlMode,
} from './external-phone-control.js';
import { VOICE_DEVICES_PATH } from './devices/device-api.js';

const RETRY_MS = 2_000;

/**
 * undefined until the server has answered. Decided once per page: changing it later would replace the phone under a
 * live call. Not guessed while the API is away, because a wrong guess takes the calls into the browser.
 */
export function usePhoneControlMode(input: {
  built: WorkspacePhoneControlMode;
  apiBaseUrl: string;
  accessToken: () => string | undefined;
  signedIn: boolean;
}): WorkspacePhoneControlMode | undefined {
  const { built, apiBaseUrl, accessToken, signedIn } = input;
  const settled = built === 'device-hub' || built === 'external-simulator';
  const [mode, setMode] = useState<WorkspacePhoneControlMode | undefined>(
    settled ? built : undefined,
  );
  const decided = mode !== undefined;
  useEffect(() => {
    if (decided || !signedIn) return;
    let cancelled = false;
    let timer: number | undefined;
    const ask = async () => {
      const enabled = await askDeviceHub(() =>
        fetch(`${apiBaseUrl}${VOICE_DEVICES_PATH}`, {
          cache: 'no-store',
          headers: { authorization: `Bearer ${accessToken() ?? ''}` },
        }),
      );
      if (cancelled) return;
      if (enabled === undefined) timer = window.setTimeout(() => void ask(), RETRY_MS);
      else setMode(phoneControlModeFor(built, enabled));
    };
    void ask();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [decided, signedIn, built, apiBaseUrl, accessToken]);
  return mode;
}
