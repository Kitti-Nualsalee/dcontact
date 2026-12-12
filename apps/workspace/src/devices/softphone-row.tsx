import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import type { DeviceReadiness, VoiceDevice } from './device-api.js';

/**
 * #1158 U3: the softphone row above the status at the bottom of the v3 menu, on every page: which D-Phone device
 * carries the calls and whether it is ready. Pressing it opens the softphone panel.
 */
export function SoftphoneRow({
  device,
  readiness,
  onOpen,
}: {
  device: VoiceDevice | undefined;
  readiness: DeviceReadiness;
  onOpen: () => void;
}) {
  const { t } = useTranslation('dphone');
  const tone = readiness === 'READY' ? 'available' : device ? 'acw' : 'offline';
  const label = device
    ? `${device.label} · ${t(`deviceHub.readiness.${readiness}`)}`
    : t('deviceHub.readiness.NONE');
  return (
    <Button size="sm" variant="ghost" className="aw-softphone-row" onPress={onOpen}>
      <span className={`aw-gate-dot aw-gate-dot-${tone}`} aria-hidden="true" />
      <span className="aw-softphone-row-text">
        <span className="aw-visually-hidden">{t('deviceHub.softphone')}: </span>
        {label}
      </span>
    </Button>
  );
}
