import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ShellIcon } from './icons.js';
import styles from './LiveCallStrip.module.css';

export interface LiveCallStripProps {
  /** what is waiting, e.g. "Work in progress" — also the name of the region */
  title: string;
  /** what is live, e.g. the caller and the elapsed time — no PII beyond what the agent already sees */
  detail?: ReactNode;
  /** the way back to the live work */
  actionLabel: string;
  onAction: () => void;
  /**
   * `live` (default) = live work is waiting; `info` = news about the page itself, such as a new version;
   * `attention` = something with a deadline, such as a sign-in about to end
   */
  tone?: 'live' | 'info' | 'attention';
  /** the action is running: the button keeps its focus but does nothing */
  busy?: boolean;
}

/**
 * #1158 U2 (ADR-041): a call is live while the user is on another page of the shell —
 * a strip on top of the content with the way back; the call itself is never moved or remounted
 */
export function LiveCallStrip({
  title,
  detail,
  actionLabel,
  onAction,
  tone = 'live',
  busy = false,
}: LiveCallStripProps) {
  const strip = useRef<HTMLElement>(null);
  // the strip can go away under the user's focus: hand it to the content instead of losing it to <body>
  useLayoutEffect(() => {
    const element = strip.current;
    return () => {
      if (element?.contains(document.activeElement)) document.getElementById('dc-main')?.focus();
    };
  }, []);
  return (
    <section
      ref={strip}
      className={tone === 'live' ? styles.strip : `${styles.strip} ${styles[tone]}`}
      aria-label={title}
    >
      {tone === 'live' ? (
        <span className={styles.icon}>
          <ShellIcon name="area-phone" size={18} />
        </span>
      ) : null}
      {tone === 'attention' ? (
        <span className={styles.icon}>
          <ShellIcon name="area-history" size={18} />
        </span>
      ) : null}
      <span
        className={styles.text}
        // news appears on its own after the page loaded: announce it (a live call is announced by the call).
        // The button stays outside, so a label that changes is not read out with the whole strip again.
        role={tone === 'live' ? undefined : 'status'}
      >
        <span className={styles.title}>{title}</span>
        {detail ? <span className={styles.detail}>{detail}</span> : null}
      </span>
      <button
        type="button"
        className={styles.action}
        aria-disabled={busy || undefined}
        onClick={busy ? undefined : onAction}
      >
        {actionLabel}
      </button>
    </section>
  );
}
