import type { ReactNode } from 'react';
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
  /** `live` (default) = live work is waiting; `info` = news about the page itself, such as a new version */
  tone?: 'live' | 'info';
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
}: LiveCallStripProps) {
  return (
    <section
      className={tone === 'info' ? `${styles.strip} ${styles.info}` : styles.strip}
      aria-label={title}
      // a new version appears on its own after the page loaded: announce it (a live call is announced by the call)
      role={tone === 'info' ? 'status' : undefined}
    >
      {tone === 'live' ? (
        <span className={styles.icon}>
          <ShellIcon name="area-phone" size={18} />
        </span>
      ) : null}
      <span className={styles.text}>
        <span className={styles.title}>{title}</span>
        {detail ? <span className={styles.detail}>{detail}</span> : null}
      </span>
      <button type="button" className={styles.action} onClick={onAction}>
        {actionLabel}
      </button>
    </section>
  );
}
