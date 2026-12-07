/** Microphone and speaker pickers. An unplugged choice shows as the system default, which is what is used then. */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '@d-contact/ui-react';
import type { AppSettings } from '../shared/bridge';

const SYSTEM = 'system';

export function AudioDevices(props: { settings: AppSettings }) {
  const { t } = useTranslation();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      void navigator.mediaDevices
        .enumerateDevices()
        .then((found) => live && setDevices(found))
        .catch(() => undefined);
    load();
    navigator.mediaDevices.addEventListener('devicechange', load);
    return () => {
      live = false;
      navigator.mediaDevices.removeEventListener('devicechange', load);
    };
  }, []);

  const picker = (kind: 'audioinput' | 'audiooutput', field: 'audioInput' | 'audioOutput') => {
    // Chromium also lists "default" and "communications" as aliases of real devices
    const options = devices
      .filter(
        (device) =>
          device.kind === kind && !['', 'default', 'communications'].includes(device.deviceId),
      )
      .map((device, index) => ({
        id: device.deviceId,
        label: device.label || t('settings.unnamed', { number: index + 1 }),
      }));
    const chosen = props.settings[field];
    return (
      <Select
        label={t(kind === 'audioinput' ? 'settings.input' : 'settings.output')}
        options={[{ id: SYSTEM, label: t('settings.systemDefault') }, ...options]}
        selectedKey={options.some((option) => option.id === chosen) ? chosen : SYSTEM}
        onSelectionChange={(key) =>
          void window.dphone.updateSettings({ [field]: key === SYSTEM ? '' : String(key) })
        }
      />
    );
  };
  return (
    <div className="dpd-audio">
      {picker('audioinput', 'audioInput')}
      {picker('audiooutput', 'audioOutput')}
    </div>
  );
}
