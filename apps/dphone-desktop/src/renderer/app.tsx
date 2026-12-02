import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Switch } from '@d-contact/ui-react';
import { DeviceClient, type DeviceSnapshot, type SocketLike } from '../core/device-client';
import type { AppSettings, BootInfo, CallAction, SessionUser } from '../shared/bridge';
import type { Locale } from '../shared/i18n';
import { probeMicrophone, Ringtone } from './media';
import { SipJsTransport } from './sip-transport';

const bridge = window.dphone;

type Tone = 'ok' | 'warn' | 'bad' | 'idle';

function StatusRow(props: { label: string; tone: Tone; text: string; children?: ReactNode }) {
  return (
    <div className="dpd-row">
      <dt>{props.label}</dt>
      <dd>
        <span className="dpd-dot" data-tone={props.tone} aria-hidden="true" />
        <span>{props.text}</span>
      </dd>
      {props.children ? <dd className="dpd-row-action">{props.children}</dd> : null}
    </div>
  );
}

function Header(props: { user: SessionUser | null; action?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <header className="dpd-header">
      <img src="./icon-64.png" width="40" height="40" alt="" />
      <div className="dpd-title">
        <h1>{t('app.title')}</h1>
        <p>{props.user ? props.user.name : t('app.subtitle')}</p>
      </div>
      {props.action}
    </header>
  );
}

function Settings(props: { settings: AppSettings }) {
  const { t } = useTranslation();
  const setLocale = (locale: Locale) => void bridge.updateSettings({ locale });
  return (
    <section className="dpd-card" aria-labelledby="dpd-settings">
      <h2 id="dpd-settings">{t('settings.label')}</h2>
      <Switch
        isSelected={props.settings.openAtLogin}
        onChange={(openAtLogin) => void bridge.updateSettings({ openAtLogin })}
      >
        {t('settings.openAtLogin')}
      </Switch>
      <div className="dpd-languages" role="group" aria-label={t('settings.language')}>
        {(['th', 'en'] as const).map((locale) => (
          <Button
            key={locale}
            size="sm"
            variant={props.settings.locale === locale ? 'secondary' : 'ghost'}
            aria-pressed={props.settings.locale === locale}
            onPress={() => setLocale(locale)}
          >
            {t(`languages.${locale}`)}
          </Button>
        ))}
      </div>
    </section>
  );
}

function NotConfigured(props: { reason: 'MISSING' | 'INVALID' }) {
  const { t } = useTranslation();
  return (
    <main className="dpd-shell">
      <Header user={null} />
      <section className="dpd-card" role="alert">
        <h2>{t('notConfigured.title')}</h2>
        <p>{t(`notConfigured.${props.reason}`)}</p>
      </section>
    </main>
  );
}

function SignIn(props: { host: string; settings: AppSettings }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const signIn = async () => {
    setPending(true);
    setError(undefined);
    const result = await bridge.login();
    setPending(false);
    if (!result.ok && result.code !== 'LOGIN_CANCELLED') setError(result.code);
  };
  const errorKey = error && t(`signIn.error.${error}`, { defaultValue: '' });
  return (
    <main className="dpd-shell">
      <Header user={null} />
      <section className="dpd-card dpd-sign-in" aria-labelledby="dpd-sign-in">
        <h2 id="dpd-sign-in">{t('signIn.title')}</h2>
        <p>{t('signIn.description')}</p>
        <p className="dpd-muted">{t('signIn.server', { host: props.host })}</p>
        {pending ? (
          <>
            <p role="status">{t('signIn.pending')}</p>
            <Button onPress={() => void bridge.cancelLogin()}>{t('signIn.cancel')}</Button>
          </>
        ) : (
          <Button variant="primary" onPress={() => void signIn()}>
            {t('signIn.button')}
          </Button>
        )}
        {error ? (
          <p className="dpd-error" role="alert">
            {errorKey || t('signIn.error.UNKNOWN')}
          </p>
        ) : null}
      </section>
      <Settings settings={props.settings} />
    </main>
  );
}

function useElapsed(active: boolean): string {
  const [startedAt, setStartedAt] = useState<number>();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) {
      setStartedAt(undefined);
      return;
    }
    setStartedAt(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const seconds = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function Phone(props: {
  boot: BootInfo;
  hubUrl: string;
  user: SessionUser;
  settings: AppSettings;
}) {
  const { t } = useTranslation();
  const { boot, hubUrl } = props;
  const { deviceLabel, appVersion } = boot;
  const client = useRef<DeviceClient | undefined>(undefined);
  const transport = useRef<SipJsTransport | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>();
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [notice, setNotice] = useState<string>();
  const deviceId = useRef<string | null>(boot.deviceId);
  const elapsed = useElapsed(snapshot?.call === 'ACTIVE');
  const [generation, setGeneration] = useState(0);

  const create = useCallback(() => {
    // the call audio plays from an element outside the DOM, so it exists before the first render
    const element = new Audio();
    element.autoplay = true;
    const ringtone = new Ringtone();
    let device: DeviceClient | undefined = undefined;
    const sip = new SipJsTransport(element, {
      ringing: () => device?.sipRinging(),
      established: () => device?.sipEstablished(),
      ended: () => device?.sipEnded(),
      lost: () => device?.sipLost(),
      audioBlocked: setAudioBlocked,
    });
    device = new DeviceClient({
      hubUrl,
      accessToken: async (options) =>
        (await bridge.accessToken(options?.force === true)) ?? undefined,
      deviceId: deviceId.current ?? undefined,
      onDeviceId: (id) => {
        deviceId.current = id;
        void bridge.setDeviceId(id);
      },
      label: deviceLabel,
      appVersion,
      sip,
      microphone: probeMicrophone,
      // browser WebSocket has the SocketLike shape; its handler types are just narrower
      openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      onChange: (next) => {
        setSnapshot(next);
        if (next.call === 'RINGING') ringtone.start();
        else ringtone.stop();
        bridge.reportState({
          signedIn: true,
          online: next.connection === 'ONLINE',
          attached: next.attached,
          sip: next.sip,
          microphone: next.microphone,
          call: next.call,
        });
      },
    });
    client.current = device;
    transport.current = sip;
    setSnapshot(device.snapshot());
    device.start();
    return () => {
      ringtone.stop();
      void device?.stop();
      element.srcObject = null;
    };
  }, [hubUrl, deviceLabel, appVersion]);

  useEffect(() => create(), [create, generation]);

  useEffect(() => {
    const offToken = bridge.onAccessToken((token) => client.current?.tokenRefreshed(token));
    const offAction = bridge.onCallAction((action: CallAction) => void run(action));
    const onDeviceChange = () => void client.current?.refreshMicrophone();
    navigator.mediaDevices?.addEventListener('devicechange', onDeviceChange);
    return () => {
      offToken();
      offAction();
      navigator.mediaDevices?.removeEventListener('devicechange', onDeviceChange);
    };
  }, []);

  async function run(action: CallAction | 'mute') {
    const device = client.current;
    if (!device) return;
    setNotice(undefined);
    const result =
      action === 'accept'
        ? await device.answer()
        : action === 'decline'
          ? await device.decline()
          : action === 'hangup'
            ? await device.hangUp()
            : await device.toggleMute();
    if (!result.ok && result.reason) setNotice(result.reason);
  }

  const retry = () => {
    if (snapshot?.stopReason === 'REVOKED') {
      // a revoked id is refused forever: register as a new device
      deviceId.current = null;
      void bridge.setDeviceId(null);
      setGeneration((value) => value + 1);
      return;
    }
    client.current?.start();
  };

  const signOut = async () => {
    await client.current?.stop();
    bridge.reportState({
      signedIn: false,
      online: false,
      attached: false,
      sip: 'UNREGISTERED',
      microphone: 'UNKNOWN',
      call: 'IDLE',
    });
    await bridge.logout();
  };

  if (!snapshot) return null;
  const busy = snapshot.call !== 'IDLE';
  const connectionTone: Tone =
    snapshot.connection === 'ONLINE' ? 'ok' : snapshot.connection === 'STOPPED' ? 'bad' : 'warn';
  const sipTone: Tone =
    snapshot.sip === 'REGISTERED'
      ? 'ok'
      : snapshot.sip === 'FAILED'
        ? 'bad'
        : snapshot.sip === 'REGISTERING'
          ? 'warn'
          : 'idle';
  const micTone: Tone =
    snapshot.microphone === 'READY' ? 'ok' : snapshot.microphone === 'UNKNOWN' ? 'idle' : 'bad';
  const noticeText = notice && t(`call.failed.${notice}`, { defaultValue: '' });

  return (
    <main className="dpd-shell">
      <Header
        user={props.user}
        action={
          <Button
            size="sm"
            variant="ghost"
            isDisabled={busy}
            aria-describedby={busy ? 'dpd-sign-out-busy' : undefined}
            onPress={() => void signOut()}
          >
            {t('account.signOut')}
          </Button>
        }
      />
      {busy ? (
        <p id="dpd-sign-out-busy" className="dpd-visually-hidden">
          {t('account.signOutBusy')}
        </p>
      ) : null}

      <section className="dpd-card dpd-call" data-call={snapshot.call} aria-labelledby="dpd-call">
        <h2 id="dpd-call" className="dpd-label">
          {t('call.label')}
        </h2>
        <p className="dpd-call-state" role="status" aria-live="assertive">
          {t(`call.${snapshot.call}`)}
          {snapshot.call === 'ACTIVE' ? <span className="dpd-timer">{elapsed}</span> : null}
        </p>
        {snapshot.call === 'RINGING' ? (
          <div className="dpd-actions">
            <Button variant="primary" onPress={() => void run('accept')}>
              {t('call.accept')}
            </Button>
            <Button onPress={() => void run('decline')}>{t('call.decline')}</Button>
          </div>
        ) : null}
        {snapshot.call === 'ACTIVE' ? (
          <div className="dpd-actions">
            <Button aria-pressed={snapshot.muted} onPress={() => void run('mute')}>
              {snapshot.muted ? t('call.unmute') : t('call.mute')}
            </Button>
            <Button variant="danger" onPress={() => void run('hangup')}>
              {t('call.hangup')}
            </Button>
          </div>
        ) : null}
        {audioBlocked && snapshot.call === 'ACTIVE' ? (
          <div className="dpd-inline-alert" role="alert">
            <p>{t('call.audioBlocked')}</p>
            <Button
              size="sm"
              onPress={() => void transport.current?.playAudio().catch(() => undefined)}
            >
              {t('call.enableAudio')}
            </Button>
          </div>
        ) : null}
        {notice ? (
          <p className="dpd-error" role="alert">
            {noticeText || t('call.failed.SIP_FAILED')}
          </p>
        ) : null}
      </section>

      <section className="dpd-card" aria-labelledby="dpd-status">
        <h2 id="dpd-status" className="dpd-visually-hidden">
          {t('connection.statusTitle')}
        </h2>
        <dl className="dpd-status">
          <StatusRow
            label={t('connection.label')}
            tone={connectionTone}
            text={
              snapshot.connection === 'STOPPED' && snapshot.stopReason
                ? t(`connection.stop.${snapshot.stopReason}`)
                : t(`connection.${snapshot.connection}`)
            }
          >
            {snapshot.connection === 'STOPPED' &&
            snapshot.stopReason !== 'UNSUPPORTED' &&
            snapshot.stopReason !== 'FORBIDDEN' ? (
              <Button size="sm" onPress={retry}>
                {t('connection.retry')}
              </Button>
            ) : null}
          </StatusRow>
          <StatusRow
            label={t('attach.label')}
            tone={snapshot.attached ? 'ok' : 'warn'}
            text={
              snapshot.attached
                ? t('attach.attached')
                : t('attach.notAttached', { label: boot.deviceLabel })
            }
          />
          <StatusRow label={t('sip.label')} tone={sipTone} text={t(`sip.${snapshot.sip}`)} />
          <StatusRow label={t('mic.label')} tone={micTone} text={t(`mic.${snapshot.microphone}`)}>
            {snapshot.microphone === 'DENIED' || snapshot.microphone === 'MISSING' ? (
              <div className="dpd-actions">
                {snapshot.microphone === 'DENIED' ? (
                  <Button size="sm" onPress={() => void bridge.openMicrophoneSettings()}>
                    {t('mic.openSettings')}
                  </Button>
                ) : null}
                <Button size="sm" onPress={() => void client.current?.refreshMicrophone()}>
                  {t('mic.check')}
                </Button>
              </div>
            ) : null}
          </StatusRow>
        </dl>
      </section>

      <section className="dpd-card" aria-labelledby="dpd-hotkeys">
        <h2 id="dpd-hotkeys">{t('hotkeys.label')}</h2>
        <dl className="dpd-hotkeys">
          <div>
            <dt>{t('hotkeys.accept')}</dt>
            <dd>
              <kbd>{boot.hotkeys.accept}</kbd>
            </dd>
          </div>
          <div>
            <dt>{t('hotkeys.hangup')}</dt>
            <dd>
              <kbd>{boot.hotkeys.hangup}</kbd>
            </dd>
          </div>
        </dl>
      </section>

      <Settings settings={props.settings} />
      <p className="dpd-muted dpd-footer">{t('app.keepRunning')}</p>
    </main>
  );
}

export function App(props: { boot: BootInfo; onLocale(locale: Locale): void }) {
  const { boot, onLocale } = props;
  const [user, setUser] = useState<SessionUser | null>(boot.user);
  const [settings, setSettings] = useState(boot.settings);

  useEffect(() => {
    const offSession = bridge.onSession(setUser);
    const offSettings = bridge.onSettings((next) => {
      setSettings(next);
      onLocale(next.locale);
    });
    return () => {
      offSession();
      offSettings();
    };
  }, [onLocale]);

  if (!boot.config.ok) return <NotConfigured reason={boot.config.reason} />;
  if (!user) return <SignIn host={boot.config.apiHost} settings={settings} />;
  return (
    <Phone
      key={user.username}
      boot={boot}
      hubUrl={boot.config.hubUrl}
      user={user}
      settings={settings}
    />
  );
}
