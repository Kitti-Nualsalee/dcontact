/**
 * #1112 step 3: a call to the user's Phone number while the Phone area is not on screen. The D-Phone rings anyway;
 * this tells the user who calls and takes them to the Phone area, where they can also decline
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import { displayNumber, PhoneApiError, phoneApi, type PhoneCall } from './phone-api.js';
import './phone.css';

/** how often a page away from the Phone area looks for an incoming call */
export const NOTICE_POLL_MS = 3_000;

export interface PhoneIncomingNoticeProps {
  baseUrl: string;
  accessToken: () => string | undefined;
  /** the user has the Phone area and is not on it */
  enabled: boolean;
  onOpen: () => void;
}

export function PhoneIncomingNotice({
  baseUrl,
  accessToken,
  enabled,
  onOpen,
}: PhoneIncomingNoticeProps) {
  const { t } = useTranslation('workspace');
  const api = useRef(phoneApi(baseUrl, accessToken)).current;
  const [call, setCall] = useState<PhoneCall | null>(null);
  /** Phone is not open to this user after all (no role, entitlement or settings): stop asking */
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    if (!enabled || denied) {
      setCall(null);
      return;
    }
    let stopped = false;
    const look = () =>
      void api
        .current()
        .then(({ call: found }) => {
          if (!stopped) setCall(found?.state === 'incoming' ? found : null);
        })
        .catch((error: unknown) => {
          if (stopped) return;
          if (error instanceof PhoneApiError && [403, 404].includes(error.status)) setDenied(true);
          setCall(null);
        });
    look();
    const timer = window.setInterval(look, NOTICE_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [api, denied, enabled]);

  const text = call
    ? call.number
      ? t('phone.notice.incoming', { number: displayNumber(call.number) })
      : t('phone.notice.incomingWithheld')
    : '';
  return (
    <>
      {/* always present, so the call is announced when it starts */}
      <p className="phone-visually-hidden" role="status" aria-live="assertive">
        {call ? `${text}. ${t('phone.notice.hint')}` : ''}
      </p>
      {call && (
        <section className="phone-incoming-notice" aria-label={t('phone.notice.label')}>
          <p className="phone-incoming-notice-text">
            <strong>{text}</strong> <span>{t('phone.notice.hint')}</span>
          </p>
          <Button size="sm" variant="primary" onPress={onOpen}>
            {t('phone.notice.open')}
          </Button>
        </section>
      )}
    </>
  );
}
