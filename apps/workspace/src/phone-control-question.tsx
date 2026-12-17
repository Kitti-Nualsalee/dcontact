import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import { askDeviceHub, type DeviceHubTrouble } from './external-phone-control.js';
import { VOICE_DEVICES_PATH } from './devices/device-api.js';
import { useShellTokens } from './shell/tokens.js';

const TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 30_000;
/** one failure is often a moment; after this many the user is told */
const TOLD_AFTER = 3;

/**
 * In place of the Agent view until the server says whether it has Device Hub. The owner keeps the answer for the life
 * of the page: changing it later would replace the phone under a live call. Not guessed while the API is away, because
 * a wrong guess takes the calls into the browser.
 */
export function PhoneControlQuestion({
  apiBaseUrl,
  accessToken,
  signedIn,
  onAnswer,
}: {
  apiBaseUrl: string;
  accessToken: () => string | undefined;
  signedIn: boolean;
  onAnswer: (deviceHub: boolean) => void;
}) {
  const { t } = useTranslation('workspace');
  const tokensReady = useShellTokens();
  const [trouble, setTrouble] = useState<DeviceHubTrouble>();
  const [round, setRound] = useState(0);
  const answer = useRef(onAnswer);
  answer.current = onAnswer;

  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    let timer: number | undefined;
    const ask = async (failures: number) => {
      const result = await askDeviceHub(() =>
        fetch(`${apiBaseUrl}${VOICE_DEVICES_PATH}`, {
          cache: 'no-store',
          headers: { authorization: `Bearer ${accessToken() ?? ''}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      );
      if (cancelled) return;
      if (typeof result === 'boolean') {
        answer.current(result);
        return;
      }
      if (failures + 1 >= TOLD_AFTER) setTrouble(result);
      // spread out, so that an API that comes back does not meet every Agent at once
      const delay = Math.min(FIRST_RETRY_MS * 2 ** failures, LAST_RETRY_MS);
      timer = window.setTimeout(() => void ask(failures + 1), delay * (0.75 + Math.random() / 2));
    };
    void ask(0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [signedIn, apiBaseUrl, accessToken, round]);

  // the questions above do not wait for the styles
  if (!tokensReady) return null;
  return (
    <section className="aw-root aw-in-shell aw-phone-question">
      <div role="status">
        <h2>{t(trouble ? 'phoneControl.failedTitle' : 'phoneControl.title')}</h2>
        <p>{t(trouble ? `phoneControl.${trouble}` : 'phoneControl.detail')}</p>
      </div>
      {trouble ? (
        <Button variant="secondary" onPress={() => setRound((current) => current + 1)}>
          {t('phoneControl.retry')}
        </Button>
      ) : null}
    </section>
  );
}
