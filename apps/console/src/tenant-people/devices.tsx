import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatters, useTranslation } from '@d-contact/i18n/react';
import { Badge, Button, Dialog } from '@d-contact/ui-react';
import { CatalogApiError } from '../voice-routing/api.js';
import type { PeopleDevice, PeopleDirectoryApi, PeopleDirectoryUser } from './directory-api.js';

type Failure = 'VOICE_DEVICE_BUSY' | 'GENERIC';

/**
 * The D-Phones of a user, for an Admin to take one away when it is lost, or when the account is full and the user
 * cannot do it themself (ADR-039 item 4). The card is hidden while the deployment has no Device Hub
 */
export function PeopleDevices({
  api,
  user,
  onFailure,
}: {
  api: PeopleDirectoryApi;
  user: PeopleDirectoryUser;
  onFailure(error: unknown): void;
}) {
  const { t: translate } = useTranslation('tenantPeople');
  const label = translate as (key: string, values?: Record<string, unknown>) => string;
  const format = useFormatters();
  const [list, setList] = useState<{ devices: PeopleDevice[]; deviceLimit: number } | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [target, setTarget] = useState<PeopleDevice>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure>();
  const [done, setDone] = useState('');
  /** the device went away before the Admin confirmed */
  const [gone, setGone] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const title = useRef<HTMLHeadingElement>(null);
  const failure = useRef(onFailure);
  failure.current = onFailure;

  const load = useCallback(async () => {
    try {
      const next = (await api.devices?.(user.id)) ?? null;
      if (!mounted.current) return;
      setList(next);
      setLoadFailed(false);
    } catch (value) {
      if (!mounted.current) return;
      if (value instanceof CatalogApiError && [401, 403].includes(value.status))
        failure.current(value);
      else setLoadFailed(true);
    }
  }, [api, user.id]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  async function revoke(device: PeopleDevice) {
    // the button keeps the focus, so it is not disabled: a second press does nothing
    if (!api.revokeDevice || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await api.revokeDevice(user.id, device.deviceId);
      if (!mounted.current) return;
      setTarget(undefined);
      setDone(label('devices.done', { label: device.label }));
      await load();
      // the row and its button are gone: keep the keyboard on this card
      if (mounted.current) title.current?.focus();
    } catch (value) {
      if (!mounted.current) return;
      if (value instanceof CatalogApiError && [401, 403].includes(value.status)) {
        setTarget(undefined);
        failure.current(value);
        return;
      }
      const code = value instanceof CatalogApiError ? value.code : '';
      if (code === 'DEVICE_UNKNOWN') {
        // nothing left to confirm: the reason shows on the card
        setTarget(undefined);
        setGone(true);
        await load();
        if (mounted.current) title.current?.focus();
        return;
      }
      setError(code === 'VOICE_DEVICE_BUSY' ? code : 'GENERIC');
      await load();
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  if (list === null) return null;
  return (
    <section className="tp-card" aria-labelledby="tp-devices-title">
      <div>
        <h3 id="tp-devices-title" ref={title} tabIndex={-1} className="tp-devices-title">
          {label('devices.title')}
        </h3>
        {/* always present, so the result is read aloud */}
        <p role="status" className="tp-devices-done">
          {done}
        </p>
      </div>
      {gone ? (
        <p role="alert" className="tp-alert">
          {label('devices.errors.DEVICE_UNKNOWN')}
        </p>
      ) : null}
      {loadFailed ? (
        <div role="alert" className="tp-alert">
          <p>{label('devices.loadFailed')}</p>
          <Button
            variant="secondary"
            onPress={() => {
              void load().then(() => {
                // this button goes away once the list is there
                if (mounted.current) title.current?.focus();
              });
            }}
          >
            {label('devices.retry')}
          </Button>
        </div>
      ) : null}
      {list === undefined ? (
        loadFailed ? null : (
          <>
            <p role="status" className="tp-muted tp-help">
              {label('devices.loading')}
            </p>
            <div className="tp-skeleton" aria-hidden="true">
              <span />
              <span />
            </div>
          </>
        )
      ) : list.devices.length === 0 ? (
        <p className="tp-muted tp-help">{label('devices.empty')}</p>
      ) : (
        <>
          <p className="tp-muted tp-help">
            {label('devices.count', { count: list.devices.length, limit: list.deviceLimit })}
            {list.devices.length >= list.deviceLimit ? ` · ${label('devices.full')}` : ''}
          </p>
          <ul
            className="tp-devices"
            aria-label={label('devices.listLabel', { name: user.displayName })}
          >
            {list.devices.map((device) => (
              <li key={device.deviceId} className="tp-device">
                <div className="tp-device-text">
                  <span className="tp-device-name">{device.label}</span>
                  <span className="tp-badges">
                    <Badge tone="neutral">{label(`devices.kind.${device.kind}`)}</Badge>
                    <Badge tone={device.online ? 'success' : 'neutral'}>
                      {label(device.online ? 'devices.online' : 'devices.offline')}
                    </Badge>
                  </span>
                  {device.online ? null : (
                    <span className="tp-muted tp-help">
                      {label('devices.lastSeen', { when: format.dateTime(device.lastSeenAt) })}
                    </span>
                  )}
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={label('devices.revokeLabel', { label: device.label })}
                  onPress={() => {
                    setDone('');
                    setGone(false);
                    setError(undefined);
                    setTarget(device);
                  }}
                >
                  {label('devices.revoke')}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      <Dialog
        role="alertdialog"
        title={label('devices.confirmTitle', {
          label: target?.label ?? '',
          name: user.displayName,
        })}
        describedBy="tp-devices-confirm"
        isOpen={target !== undefined}
        isDismissable={!busy}
        onOpenChange={(open) => {
          if (!open && !busy) setTarget(undefined);
        }}
        footer={() => (
          <>
            <Button
              onPress={() => {
                if (!busy) setTarget(undefined);
              }}
            >
              {label('devices.cancel')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                if (target) void revoke(target);
              }}
            >
              {label('devices.confirm')}
            </Button>
          </>
        )}
      >
        <div className="tp-dialog-body" aria-busy={busy}>
          <div id="tp-devices-confirm">
            <p>{label('devices.confirmBody')}</p>
            <p>{label('devices.confirmLost')}</p>
          </div>
          {error ? (
            <p role="alert" className="tp-alert">
              {label(`devices.errors.${error}`)}
            </p>
          ) : null}
        </div>
      </Dialog>
    </section>
  );
}
