import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';

/** Seconds left at which a screen reader hears the time; every second would drown the form */
const SPOKEN = [60, 30, 10];

/** How often a call that is still open after the limit is looked at again */
const OVERDUE_MS = 15_000;

const secondsLeft = (closesAt: number) => Math.max(0, Math.ceil((closesAt - Date.now()) / 1000));
const clock = (left: number) => `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;

/**
 * AM2.2: acts when the queue's limit passes, whatever the Agent is looking at: the form may be behind another tab
 * or its pane closed. `onExpire` runs once per `closesAt`, `onOverdue` every 15 seconds after it.
 */
export function useWrapupLimit(
  closesAt: number | undefined,
  onExpire: () => void,
  onOverdue: () => void,
) {
  const expire = useRef(onExpire);
  expire.current = onExpire;
  const overdue = useRef(onOverdue);
  overdue.current = onOverdue;
  useEffect(() => {
    if (closesAt === undefined) return;
    let next = closesAt;
    const check = () => {
      if (Date.now() < next) return;
      if (next === closesAt) expire.current();
      else overdue.current();
      next = Date.now() + OVERDUE_MS;
    };
    const timer = window.setInterval(check, 500);
    // a hidden page is woken only now and then: look at once when it is shown again
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [closesAt]);
}

function useSecondsLeft(closesAt: number) {
  const [left, setLeft] = useState(() => secondsLeft(closesAt));
  useEffect(() => {
    const read = () => setLeft(secondsLeft(closesAt));
    read();
    const timer = window.setInterval(read, 500);
    return () => window.clearInterval(timer);
  }, [closesAt]);
  return left;
}

/** The time left, on the tab of the form: seen while another tab is open */
export function WrapupTimeBadge({ closesAt }: { closesAt: number }) {
  const left = useSecondsLeft(closesAt);
  return (
    <span className="aw-wrapup-badge" aria-hidden="true">
      {clock(left)}
    </span>
  );
}

/** The time left before the limit closes the call. `failed`: the save at the end did not get through. */
export function WrapupCountdown({ closesAt, failed }: { closesAt: number; failed: boolean }) {
  const { t } = useTranslation('workspace');
  const left = useSecondsLeft(closesAt);
  const [spoken, setSpoken] = useState('');
  const over = left === 0;
  const time = clock(left);
  const up = t(failed ? 'wrapup.timeUpFailed' : 'wrapup.timeUp');
  const mark = SPOKEN.filter((seconds) => left <= seconds).at(-1);
  const started = useRef(false);
  useEffect(() => {
    // set after the region is on the page, or the first message is not read
    if (over) setSpoken(up);
    else if (!started.current) setSpoken(t('wrapup.timeStart', { count: left }));
    else if (mark) setSpoken(t('wrapup.timeSpoken', { count: mark }));
    started.current = true;
    // `left` changes every second; only a mark is spoken
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mark, over, up, t]);
  return (
    <div className="aw-wrapup-time" data-tone={left <= 30 ? 'attention' : undefined}>
      <p role="timer" aria-live="off">
        {over ? up : t('wrapup.timeLeft', { time })}
      </p>
      <p className="aw-visually-hidden" role="status">
        {spoken}
      </p>
    </div>
  );
}
