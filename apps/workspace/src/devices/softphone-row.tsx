import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import { PaneIcon } from '../workspace-pane.js';
import type { DeviceReadiness, VoiceDevice } from './device-api.js';

/**
 * #1158 U3: the softphone row at the bottom of the v3 menu, on every page: which D-Phone device carries the
 * calls and whether it is ready. Pressing it opens the softphone panel. The state never rides on colour alone:
 * it is written out, and a folded menu keeps a headset icon with the full text as tooltip.
 */
export function SoftphoneRow({
  device,
  readiness,
  notStarted,
  onOpen,
}: {
  device: VoiceDevice | undefined;
  readiness: DeviceReadiness;
  /** before work starts: the device picked on the start page, nothing attached yet */
  notStarted: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation('dphone');
  const state = notStarted ? 'NOT_STARTED' : device ? readiness : 'NONE';
  const tone = state === 'READY' ? 'available' : state === 'NOT_READY' ? 'acw' : 'offline';
  const name = device?.label ?? t('deviceHub.rowNoDevice');
  const stateText = t(`deviceHub.rowState.${state}`);
  const summary = `${t('deviceHub.softphone')}: ${name} · ${stateText}`;
  return (
    <Button
      size="sm"
      variant="ghost"
      className="aw-softphone-row"
      onPress={onOpen}
      aria-label={summary}
    >
      <span className="aw-softphone-row-icon" title={summary} aria-hidden="true">
        <PaneIcon name="readiness" size={16} />
        <span className={`aw-gate-dot aw-gate-dot-${tone}`} />
      </span>
      <span className="aw-softphone-row-text" aria-hidden="true">
        <span className="aw-softphone-row-name">{name}</span>
        <span className="aw-softphone-row-state">{stateText}</span>
      </span>
    </Button>
  );
}
