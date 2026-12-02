import { useMemo } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Dialog } from '@d-contact/ui-react';
import { encodeMobileSetup, qrModules, type MobileSetup } from './mobile-setup.js';

const QUIET_ZONE = 4;

/** the QR drawn as one SVG path: no canvas or image URL, so the Workspace CSP stays as it is */
function SetupQr(props: { text: string; label: string }) {
  const path = useMemo(() => {
    const modules = qrModules(props.text);
    let d = '';
    modules.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x + QUIET_ZONE} ${y + QUIET_ZONE}h1v1h-1z`;
      }),
    );
    return { d, size: modules.length + QUIET_ZONE * 2 };
  }, [props.text]);
  return (
    <svg
      className="aw-hub-mobile-qr"
      viewBox={`0 0 ${path.size} ${path.size}`}
      role="img"
      aria-label={props.label}
      shapeRendering="crispEdges"
    >
      <rect width={path.size} height={path.size} className="aw-hub-mobile-qr-light" />
      <path d={path.d} className="aw-hub-mobile-qr-dark" />
    </svg>
  );
}

/** #1108 QR option A: set up D-Phone on a phone without typing the server or the username */
export function MobileSetupDialog(props: {
  setup: MobileSetup;
  isOpen: boolean;
  onOpenChange(open: boolean): void;
}) {
  const { t } = useTranslation('dphone');
  return (
    <Dialog
      isOpen={props.isOpen}
      onOpenChange={props.onOpenChange}
      title={t('deviceHub.mobile.title')}
      describedBy="device-hub-mobile-steps"
      footer={(close) => <Button onPress={close}>{t('deviceHub.mobile.close')}</Button>}
    >
      <div className="aw-hub-mobile">
        <SetupQr text={encodeMobileSetup(props.setup)} label={t('deviceHub.mobile.qrLabel')} />
        <ol id="device-hub-mobile-steps" className="aw-hub-mobile-steps">
          <li>{t('deviceHub.mobile.step1')}</li>
          <li>{t('deviceHub.mobile.step2')}</li>
          <li>{t('deviceHub.mobile.step3', { host: new URL(props.setup.apiUrl).host })}</li>
          <li>{t('deviceHub.mobile.step4', { username: props.setup.username })}</li>
          <li>{t('deviceHub.mobile.step5')}</li>
        </ol>
        <p className="aw-note">{t('deviceHub.mobile.noSecret')}</p>
      </div>
    </Dialog>
  );
}
