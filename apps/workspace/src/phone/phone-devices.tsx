import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatters, useTranslation } from '@d-contact/i18n/react';
import { Badge, Button, Dialog, toastQueue } from '@d-contact/ui-react';
import { deviceListFull } from '../devices/device-api.js';
import {
  PhoneApiError,
  type PhoneApi,
  type PhoneDeviceList,
  type PhoneDeviceSummary,
} from './phone-api.js';
import '../devices/device-hub.css';

const POLL_MS = 10_000;

type Problem = 'VOICE_DEVICE_BUSY' | 'DEVICE_UNKNOWN' | 'GENERIC';

/**
 * The user's own D-Phones on the Phone page. A user who is not an Agent has no Softphone panel, so this is where they
 * make room when the account is full. Nothing shows while the deployment has no Device Hub
 */
export function PhoneDevices({ api, active }: { api: PhoneApi; active: boolean }) {
  const { t } = useTranslation('dphone');
  const format = useFormatters();
  const [list, setList] = useState<PhoneDeviceList | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [revoking, setRevoking] = useState<PhoneDeviceSummary>();
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const next = await api.devices();
      if (current !== generation.current) return;
      setList(next);
      setLoadFailed(false);
    } catch {
      if (current === generation.current) setLoadFailed(true);
    }
  }, [api]);

  // once when the page shows, to know whether to offer the button; then only while the list is on screen
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);
  useEffect(() => {
    if (!open) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [open, refresh]);

  async function revoke(device: PhoneDeviceSummary) {
    setPending(true);
    setProblem(undefined);
    try {
      await api.revokeDevice(device.deviceId);
      toastQueue.add({ title: t('deviceHub.toast.revoked'), tone: 'success' }, { timeout: 4000 });
    } catch (error) {
      const code = error instanceof PhoneApiError ? error.code : undefined;
      setProblem(code === 'VOICE_DEVICE_BUSY' || code === 'DEVICE_UNKNOWN' ? code : 'GENERIC');
    } finally {
      setPending(false);
      void refresh();
    }
  }

  if (list === null || (list === undefined && !loadFailed)) return null;
  return (
    <>
      <Button
        onPress={() => {
          setProblem(undefined);
          setOpen(true);
        }}
      >
        {t('deviceHub.title')}
      </Button>
      <Dialog title={t('deviceHub.title')} isOpen={open} onOpenChange={setOpen}>
        <div className="phone-devices" aria-busy={pending}>
          {loadFailed ? (
            <div className="aw-hub-device-problem" role="alert">
              <p>{t('deviceHub.loadFailed')}</p>
              <Button size="sm" onPress={() => void refresh()}>
                {t('deviceHub.retry')}
              </Button>
            </div>
          ) : null}
          {list ? (
            <>
              <p>{t('phoneDevices.description')}</p>
              {deviceListFull(list) ? (
                <p role="status">{t('deviceHub.full', { limit: list.deviceLimit })}</p>
              ) : null}
              {list.devices.length === 0 ? (
                <p>{t('phoneDevices.empty')}</p>
              ) : (
                <ul className="aw-hub-device-list" aria-label={t('deviceHub.listLabel')}>
                  {list.devices.map((device) => (
                    <li key={device.deviceId} className="aw-hub-device">
                      <div className="aw-hub-device-head">
                        <p className="aw-hub-device-name">{device.label}</p>
                        <Badge tone="neutral">{t(`deviceHub.kind.${device.kind}`)}</Badge>
                        <Badge tone={device.online ? 'success' : 'neutral'}>
                          {t(device.online ? 'deviceHub.online' : 'deviceHub.offline')}
                        </Badge>
                      </div>
                      {device.online ? null : (
                        <p className="aw-hub-device-meta">
                          {t('deviceHub.lastSeen', { when: format.dateTime(device.lastSeenAt) })}
                        </p>
                      )}
                      <div className="aw-hub-device-actions">
                        <Button
                          variant="ghost"
                          isDisabled={pending}
                          aria-label={t('phoneDevices.revokeLabel', { label: device.label })}
                          onPress={() => setRevoking(device)}
                        >
                          {t('deviceHub.revoke')}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
          {problem ? <p role="alert">{t(`deviceHub.error.${problem}`)}</p> : null}
        </div>
        <Dialog
          isOpen={revoking !== undefined}
          onOpenChange={(next) => {
            if (!next) setRevoking(undefined);
          }}
          role="alertdialog"
          describedBy="phone-devices-revoke-body"
          title={t('deviceHub.revokeTitle', { label: revoking?.label ?? '' })}
          footer={(close) => (
            <>
              <Button variant="ghost" onPress={close}>
                {t('deviceHub.cancel')}
              </Button>
              <Button
                variant="danger"
                onPress={() => {
                  const device = revoking;
                  close();
                  if (device) void revoke(device);
                }}
              >
                {t('deviceHub.revokeConfirm')}
              </Button>
            </>
          )}
        >
          <p id="phone-devices-revoke-body">{t('deviceHub.revokeBody')}</p>
        </Dialog>
      </Dialog>
    </>
  );
}
