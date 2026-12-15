import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';

/** Seconds left at which a screen reader hears the time; every second would drown the form */
const SPOKEN = [60, 30, 10];

/** The server closes what this page could not save 10 seconds after the limit; by then it has */
const OVERDUE_MS = 15_000;

/**
 * AM2.2: the time left before the queue's limit closes the call. `onExpire` runs once per `closesAt`;
 * `onOverdue` runs from 15 seconds later on, while the form is still open.
 */
export function WrapupCountdown({
  closesAt,
  onExpire,
  onOverdue,
}: {
  closesAt: number;
  onExpire(): void;
  onOverdue(): void;
}) {
  const { t } = useTranslation('workspace');
  const [now, setNow] = useState(() => Date.now());
  const expire = useRef(onExpire);
  expire.current = onExpire;
  const overdue = useRef(onOverdue);
  overdue.current = onOverdue;
  const left = Math.max(0, Math.ceil((closesAt - now) / 1000));
  const over = left === 0;
  useEffect(() => {
    if (over) {
      expire.current();
      const check = window.setInterval(() => overdue.current(), OVERDUE_MS);
      return () => window.clearInterval(check);
    }
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [over, closesAt]);
  const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  const spoken = SPOKEN.filter((seconds) => left <= seconds).at(-1);
  return (
    <div className="aw-wrapup-time" data-tone={left <= 30 ? 'attention' : undefined}>
      <p role="timer" aria-live="off">
        {over ? t('wrapup.timeUp') : t('wrapup.timeLeft', { time })}
      </p>
      <p className="aw-visually-hidden" role="status">
        {over ? t('wrapup.timeUp') : spoken ? t('wrapup.timeSpoken', { count: spoken }) : ''}
      </p>
    </div>
  );
}
