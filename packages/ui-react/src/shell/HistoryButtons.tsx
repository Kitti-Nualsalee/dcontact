import { useUiText } from '../i18n.js';
import { useHistorySteps } from './history.js';
import { ShellIcon } from './icons.js';
import styles from './TopBar.module.css';

/** #1187 U7.2: Back and Forward between the pages opened since this document loaded */
export function HistoryButtons() {
  const t = useUiText();
  const steps = useHistorySteps();
  if (steps === undefined) return null;
  const button = (label: string, icon: string, enabled: boolean, go: () => void) => (
    <button
      type="button"
      className={styles.historyButton}
      aria-label={label}
      title={label}
      // stays focusable at the end of the history, so the keyboard does not lose its place
      aria-disabled={!enabled}
      onClick={() => enabled && go()}
    >
      <ShellIcon name={icon} size={18} />
    </button>
  );
  return (
    <div role="group" aria-label={t('shell.history')} className={styles.history}>
      {button(t('shell.back'), 'history-back', steps === 'back' || steps === 'both', () =>
        window.history.back(),
      )}
      {button(t('shell.forward'), 'history-forward', steps === 'forward' || steps === 'both', () =>
        window.history.forward(),
      )}
    </div>
  );
}
