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
 * make room when the account is full. Nothing shows while the deployment has no Device Hub. A modal must not cover a
 * call: it closes when one starts, and waits until the call is done
 */
export function PhoneDevices({
  api,
  active,
  live,
  onInterrupted,
}: {
  api: PhoneApi;
  active: boolean;
  /** a Phone call is ringing or in progress */
  live: boolean;
  /** a call closed the open dialog: the focus belongs on the call */
  onInterrupted: () => void;
}) {
  const { t } = useTranslation('dphone');
  const format = useFormatters();
  const [list, setList] = useState<PhoneDeviceList | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [revoking, setRevoking] = useState<PhoneDeviceSummary>();
  const generation = useRef(0);
  const inFlight = useRef(false);
  const summary = useRef<HTMLParagraphElement>(null);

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
  const interrupted = useRef(onInterrupted);
  interrupted.current = onInterrupted;
  const isOpen = useRef(open);
  isOpen.current = open;
  useEffect(() => {
    if (!live && active) return;
    const covering = isOpen.current;
    setRevoking(undefined);
    setOpen(false);
    if (!covering || !active) return;
    // after the dialog has given the focus back
    const timer = window.setTimeout(() => interrupted.current(), 50);
    return () => window.clearTimeout(timer);
  }, [live, active]);

  async function revoke(device: PhoneDeviceSummary) {
    // the button keeps the focus, so it is not disabled: a second press does nothing
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setProblem(undefined);
    try {
      await api.revokeDevice(device.deviceId);
      toastQueue.add({ title: t('deviceHub.toast.revoked'), tone: 'success' }, { timeout: 4000 });
      setRevoking(undefined);
      await refresh();
      // the row and its button are gone: keep the keyboard inside the dialog
      summary.current?.focus();
    } catch (error) {
      const code = error instanceof PhoneApiError ? error.code : undefined;
      setProblem(code === 'VOICE_DEVICE_BUSY' || code === 'DEVICE_UNKNOWN' ? code : 'GENERIC');
      if (code === 'DEVICE_UNKNOWN') {
        // nothing left to confirm: the reason shows above the list
        setRevoking(undefined);
        await refresh();
        summary.current?.focus();
      } else void refresh();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  if (list === null || (list === undefined && !loadFailed)) return null;
  const problemText = problem ? (
    <p className="phone-problem" role="alert">
      {problem === 'DEVICE_UNKNOWN'
        ? t('deviceHub.error.DEVICE_UNKNOWN')
        : t(`phoneDevices.error.${problem}`)}
    </p>
  ) : null;
  return (
    <div className="phone-devices-entry">
      {live ? (
        <p id="phone-devices-wait" className="phone-devices-wait">
          {t('phoneDevices.afterCall')}
        </p>
      ) : null}
      <Button
        isDisabled={live}
        aria-describedby={live ? 'phone-devices-wait' : undefined}
        onPress={() => {
          setProblem(undefined);
          setOpen(true);
        }}
      >
        {t('deviceHub.title')}
      </Button>
      <Dialog title={t('deviceHub.title')} isOpen={open} onOpenChange={setOpen}>
        <div className="phone-devices">
          {loadFailed ? (
            <div className="phone-problem" role="alert">
              <p>{t('deviceHub.loadFailed')}</p>
              <Button size="sm" onPress={() => void refresh()}>
                {t('deviceHub.retry')}
              </Button>
            </div>
          ) : null}
          {revoking ? null : problemText}
          {list ? (
            <>
              <p ref={summary} tabIndex={-1} className="phone-devices-summary">
                {list.devices.length === 0
                  ? t('phoneDevices.empty')
                  : t('phoneDevices.description')}
              </p>
              {deviceListFull(list) ? (
                <p role="status">{t('deviceHub.full', { limit: list.deviceLimit })}</p>
              ) : null}
              {list.devices.length === 0 ? null : (
                <ul className="phone-devices-list" aria-label={t('deviceHub.listLabel')}>
                  {list.devices.map((device) => (
                    <li key={device.deviceId} className="phone-device">
                      <div className="phone-device-text">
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
                      </div>
                      <Button
                        size="sm"
                        aria-label={t('phoneDevices.revokeLabel', { label: device.label })}
                        onPress={() => {
                          setProblem(undefined);
                          setRevoking(device);
                        }}
                      >
                        {t('phoneDevices.revoke')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </div>
        <Dialog
          isOpen={revoking !== undefined}
          onOpenChange={(next) => {
            if (next || inFlight.current) return;
            setRevoking(undefined);
            setProblem(undefined);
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
                  if (revoking) void revoke(revoking);
                }}
              >
                {t('deviceHub.revokeConfirm')}
              </Button>
            </>
          )}
        >
          <div className="phone-devices-confirm" aria-busy={pending}>
            <div id="phone-devices-revoke-body">
              <p>{t('phoneDevices.revokeCall')}</p>
              <p>{t('deviceHub.revokeBody')}</p>
            </div>
            {problemText}
          </div>
        </Dialog>
      </Dialog>
    </div>
  );
}
