import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { callLabelKey } from './call-label';
import { useTranslation } from 'react-i18next';
import { Button, Switch } from '@d-contact/ui-react';
import type { DeviceSnapshot } from '@d-contact/device-protocol/client';
import {
  formatDuration,
  isMissed,
  isToday,
  type CallRecord,
} from '@d-contact/device-protocol/call-log';
import type { AppSettings, BootInfo, SessionUser } from '../shared/bridge';
import { AudioDevices } from './audio-devices';
import { CallScreen } from './call-screen';
import { Icon, type IconName } from './icons';
import { parts, readiness, readinessTone, type Tone } from '@d-contact/dphone-web/readiness';
import { useDevice, type Device } from './use-device';
import { useWork } from './use-work';
import { useCrmPop } from './use-crm-pop';
import { WorkTab } from './work-tab';
import { WrapupScreen } from './wrapup-screen';
import { useFlowData } from './use-flow-data';
import { showCallScreen, wrapupNeedsHangup, type ScreenInput } from './screen-choice';

const bridge = window.dphone;

/** key names as screen readers should say them: macOS symbols are read as punctuation otherwise */
const KEY_NAMES: Record<string, string> = { '⌘': 'Command ', '⌥': 'Option ', '⇧': 'Shift ' };
function spokenShortcut(label: string): string {
  return [...label]
    .map((char) => KEY_NAMES[char] ?? char)
    .join('')
    .replaceAll('+', ' ')
    .trim();
}

const BADGE: Record<Tone, IconName> = { ok: 'check', warn: 'wait', bad: 'alert', idle: 'idle' };

/** the D-Contact mark inside a ring that takes the colour of the phone's state */
function StatusMark(props: { tone?: Tone }) {
  return (
    <div className="dpd-mark" data-tone={props.tone}>
      <img src="./icon-192.png" width="96" height="96" alt="" />
      {props.tone ? (
        <span className="dpd-mark-badge">
          <Icon name={BADGE[props.tone]} size={18} />
        </span>
      ) : null}
    </div>
  );
}

function Welcome(props: { title: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="dpd-welcome">
      <div className="dpd-hero">
        <StatusMark />
        <h1>{props.title}</h1>
        {props.children}
      </div>
      {props.footer}
    </main>
  );
}

function LanguageChoice(props: { settings: AppSettings }) {
  const { t } = useTranslation();
  return (
    <div className="dpd-field" role="group" aria-labelledby="dpd-language">
      <span id="dpd-language">{t('settings.language')}</span>
      <div className="dpd-choice">
        {(['th', 'en'] as const).map((locale) => (
          <button
            type="button"
            key={locale}
            aria-pressed={props.settings.locale === locale}
            onClick={() => void bridge.updateSettings({ locale })}
          >
            <span lang={locale}>{t(`languages.${locale}`)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function ThemeChoice(props: { settings: AppSettings }) {
  const { t } = useTranslation();
  return (
    <div className="dpd-field" role="group" aria-labelledby="dpd-theme">
      <span id="dpd-theme">{t('settings.theme')}</span>
      <div className="dpd-choice">
        {(['dark', 'light'] as const).map((theme) => (
          <button
            type="button"
            key={theme}
            aria-pressed={props.settings.theme === theme}
            onClick={() => void bridge.updateSettings({ theme })}
          >
            <Icon name={theme === 'dark' ? 'moon' : 'sun'} size={18} />
            <span>{t(`settings.${theme}`)}</span>
          </button>
        ))}
      </div>
    </div>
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
  const errorText = error && t(`signIn.error.${error}`, { defaultValue: '' });
  return (
    <Welcome title={t('app.title')} footer={<LanguageChoice settings={props.settings} />}>
      <p className="dpd-hint" role="status">
        {pending ? t('signIn.pending') : t('signIn.description')}
      </p>
      {pending ? (
        <Button className="dpd-wide" onPress={() => void bridge.cancelLogin()}>
          {t('signIn.cancel')}
        </Button>
      ) : (
        <Button className="dpd-wide" variant="primary" onPress={() => void signIn()}>
          {t('signIn.button')}
        </Button>
      )}
      {error ? (
        <p className="dpd-error" role="alert">
          {errorText || t('signIn.error.UNKNOWN')}
        </p>
      ) : null}
      <p className="dpd-small">{t('signIn.server', { host: props.host })}</p>
    </Welcome>
  );
}

const PARTS = [
  ['hub', 'cloud'],
  ['workspace', 'monitor'],
  ['line', 'phone'],
  ['mic', 'mic'],
] as const;

function Home(props: {
  device: Device;
  snapshot: DeviceSnapshot;
  deviceLabel: string;
  agent: boolean;
}) {
  const { t } = useTranslation();
  const { device, snapshot, agent } = props;
  const state = readiness(snapshot, { agent });
  const tones = parts(snapshot);
  // a Phone-line-only user is never selected in Workspace: that part would wait forever
  const shownParts = agent ? PARTS : PARTS.filter(([part]) => part !== 'workspace');

  let hint: string | undefined;
  let action: ReactNode = null;
  if (state === 'STOPPED' && snapshot.stopReason) {
    const reason = snapshot.stopReason;
    hint = t(`connection.stop.${reason}`);
    if (reason === 'AUTH' || reason === 'SIGNED_OUT')
      action = (
        <Button variant="primary" onPress={() => void device.signOut()}>
          {t('connection.signInAgain')}
        </Button>
      );
    if (reason === 'REVOKED' || reason === 'REPLACED' || reason === 'DEVICE_LIMIT')
      action = (
        <Button variant="primary" onPress={device.retry}>
          {t(reason === 'REVOKED' ? 'connection.registerAgain' : 'connection.retry')}
        </Button>
      );
  } else if (state === 'MIC') {
    const denied = snapshot.microphone === 'DENIED';
    hint = t(denied ? 'mic.DENIED' : 'mic.MISSING');
    action = (
      <>
        {denied ? (
          <Button variant="primary" onPress={() => void bridge.openMicrophoneSettings()}>
            {t('mic.openSettings')}
          </Button>
        ) : null}
        <Button onPress={device.checkMicrophone}>{t('mic.check')}</Button>
      </>
    );
  } else if (
    state === 'CONNECTING' ||
    state === 'NOT_ATTACHED' ||
    state === 'PHONE_LINE' ||
    state === 'NO_PHONE_LINE' ||
    state === 'SIP_FAILED' ||
    state === 'READY'
  ) {
    hint = t(`hint.${state === 'PHONE_LINE' && !agent ? 'PHONE_LINE_ONLY' : state}`, {
      label: props.deviceLabel,
    });
  }

  return (
    <div className="dpd-home">
      <div className="dpd-hero">
        <StatusMark tone={readinessTone(state)} />
        <div role="status">
          <h2>{t(`readiness.${state}`)}</h2>
          {hint ? <p className="dpd-hint">{hint}</p> : null}
        </div>
        {action ? <div className="dpd-hero-actions">{action}</div> : null}
      </div>
      <ul className="dpd-parts" style={{ '--dpd-parts': shownParts.length } as CSSProperties}>
        {shownParts.map(([part, icon]) => (
          <li key={part} data-tone={tones[part]}>
            <span className="dpd-part-icon">
              <Icon name={icon} />
              <span className="dpd-dot">
                <Icon name={BADGE[tones[part]]} size={10} />
              </span>
            </span>
            <span>{t(`parts.${part}`)}</span>
            <small>{t(`parts.${tones[part]}`)}</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Connecting() {
  const { t } = useTranslation();
  return (
    <div className="dpd-home">
      <div className="dpd-hero">
        <StatusMark tone="warn" />
        <h2>{t('readiness.CONNECTING')}</h2>
      </div>
    </div>
  );
}

function Recents(props: { log: readonly CallRecord[] }) {
  const { t, i18n } = useTranslation();
  const time = new Intl.DateTimeFormat(i18n.language === 'th' ? 'th-TH' : 'en-GB', {
    hour: '2-digit',
    minute: '2-digit',
  });
  const date = new Intl.DateTimeFormat(i18n.language === 'th' ? 'th-TH' : 'en-GB', {
    day: 'numeric',
    month: 'short',
  });
  const now = Date.now();
  return (
    <div className="dpd-page">
      <h2>{t('recents.title')}</h2>
      {props.log.length === 0 ? (
        <div className="dpd-empty">
          <Icon name="recents" size={40} />
          <p>{t('recents.empty')}</p>
        </div>
      ) : (
        <ul className="dpd-recents">
          {props.log.map((record) => {
            const missed = isMissed(record);
            return (
              <li key={record.at} data-missed={missed || undefined}>
                <span className="dpd-recent-icon">
                  <Icon
                    name={
                      missed
                        ? 'missed'
                        : record.declined
                          ? 'hangup'
                          : record.outgoing
                            ? 'outgoing'
                            : 'incoming'
                    }
                  />
                </span>
                <span className="dpd-recent-who">
                  <strong>{record.name || record.number || t('call.unknown')}</strong>
                  <span>
                    {record.declined
                      ? t('recents.declined')
                      : record.outgoing
                        ? // no talk time: this phone cannot tell how long the customer was on the line
                          t('recents.outgoing')
                        : record.answered
                          ? t('recents.answered', { duration: formatDuration(record.seconds) })
                          : t('recents.missed')}
                  </span>
                </span>
                <time dateTime={new Date(record.at).toISOString()}>
                  {isToday(record.at, now) ? null : <>{date.format(record.at)} </>}
                  {time.format(record.at)}
                </time>
              </li>
            );
          })}
        </ul>
      )}
      <p className="dpd-small">{t('recents.note')}</p>
    </div>
  );
}

function Settings(props: {
  boot: BootInfo;
  user: SessionUser;
  settings: AppSettings;
  onSignOut(): void;
}) {
  const { t } = useTranslation();
  const { boot, settings } = props;
  return (
    <div className="dpd-page">
      <h2>{t('nav.settings')}</h2>
      <section className="dpd-group" aria-labelledby="dpd-sound">
        <h3 id="dpd-sound">
          <Icon name="headset" size={18} />
          {t('settings.sound')}
        </h3>
        <AudioDevices settings={settings} />
      </section>
      <section className="dpd-group" aria-labelledby="dpd-general">
        <h3 id="dpd-general">
          <Icon name="settings" size={18} />
          {t('settings.general')}
        </h3>
        <ThemeChoice settings={settings} />
        <LanguageChoice settings={settings} />
        <Switch
          isSelected={settings.openAtLogin}
          onChange={(openAtLogin) => void bridge.updateSettings({ openAtLogin })}
        >
          {t('settings.openAtLogin')}
        </Switch>
      </section>
      <section className="dpd-group" aria-labelledby="dpd-hotkeys">
        <h3 id="dpd-hotkeys">
          <Icon name="keypad" size={18} />
          {t('hotkeys.label')}
        </h3>
        <dl className="dpd-hotkeys">
          {(['accept', 'hangup'] as const).map((key) => (
            <div key={key}>
              <dt>{t(`hotkeys.${key}`)}</dt>
              <dd>
                <kbd aria-hidden="true">{boot.hotkeys[key]}</kbd>
                <span className="dpd-visually-hidden">{spokenShortcut(boot.hotkeys[key])}</span>
              </dd>
            </div>
          ))}
        </dl>
      </section>
      <Button className="dpd-wide" onPress={props.onSignOut}>
        <Icon name="signOut" size={18} />
        {t('account.signOut')}
      </Button>
      <p className="dpd-small">
        {t('app.keepRunning')}
        <br />
        {t('settings.version', { version: boot.appVersion })}
      </p>
    </div>
  );
}

type View = 'phone' | 'work' | 'recents' | 'settings';
const VIEWS: readonly (readonly [View, IconName])[] = [
  ['phone', 'phone'],
  ['work', 'work'],
  ['recents', 'recents'],
  ['settings', 'settings'],
];

function Phone(props: {
  boot: BootInfo;
  hubUrl: string;
  apiUrl: string;
  user: SessionUser;
  settings: AppSettings;
}) {
  const { t } = useTranslation();
  const { boot, user, settings } = props;
  const closeWork = useRef<() => Promise<void>>(undefined);
  const device = useDevice({
    hubUrl: props.hubUrl,
    deviceLabel: boot.deviceLabel,
    appVersion: boot.appVersion,
    settings,
    beforeStop: () => closeWork.current?.() ?? Promise.resolve(),
  });
  const { snapshot, peer } = device;
  // #1340: this app takes work itself (lease surface `dphone`); a Phone-line-only user has no customer work
  const work = useWork({
    enabled: user.agent,
    apiUrl: props.apiUrl,
    device: snapshot,
    phoneCall: device.phoneCall,
  });
  closeWork.current = work.close;
  const [view, setView] = useState<View>('phone');
  const tabs = user.agent && !work.noAgent ? VIEWS : VIEWS.filter(([name]) => name !== 'work');
  const interaction = work.snapshot?.interaction;
  const wrapupItem = work.wrapupItem;
  const wrapupId = wrapupItem?.id;
  // #1340 (B1): the CRM page of the call, when the tenant set one
  const loadChoices = useCallback(
    () => (wrapupId ? work.dispositionChoices(wrapupId) : Promise.resolve(null)),
    // `dispositionChoices` only reads the API ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wrapupId],
  );
  const call = snapshot?.call ?? 'IDLE';
  // #1359: of an own dial, whether the customer answered; unknown when another place holds the work
  const connected = interaction?.clickToCall ? interaction.state === 'ACTIVE' : undefined;
  const callLabel = callLabelKey(call, peer?.outgoing === true, connected);
  const customerCall = user.agent && snapshot?.attached === true && !device.phoneCall;
  const flowData = useFlowData(call, customerCall);
  // #1340 (B1): the CRM page of the call, when the tenant set one (also when Workspace holds the work session)
  const crmNotice = useCrmPop({
    interaction,
    call,
    deviceEnabled: customerCall,
    enabled: user.agent,
  });
  const currentTab = useRef<HTMLButtonElement>(null);
  const previousCall = useRef(call);
  useEffect(() => {
    // the call screen took the focus with it
    if (previousCall.current !== 'IDLE' && call === 'IDLE') currentTab.current?.focus();
    previousCall.current = call;
  }, [call]);
  // stays mounted while the screens change, so a screen reader hears the call begin
  const announcement = (
    <p className="dpd-visually-hidden" role="status">
      {call === 'IDLE' || !callLabel
        ? ''
        : `${t(callLabel)} ${peer?.name || peer?.number || t('call.unknown')}`}
    </p>
  );
  // the customer hung up and the server moved the call to wrap-up before SIP said so: the wrap-up comes at once
  const screen: ScreenInput = {
    callLive: !!snapshot && snapshot.call !== 'IDLE',
    phoneCall: device.phoneCall,
    wrapup: wrapupItem,
    interactionId: interaction?.id,
  };
  if (snapshot && snapshot.call !== 'IDLE' && showCallScreen(screen))
    return (
      <>
        {announcement}
        <CallScreen
          device={device}
          call={snapshot.call}
          muted={snapshot.muted}
          peer={device.peer}
          connected={connected}
          signInEnded={user.signInEnded === true}
          flowData={flowData}
          crmNotice={crmNotice}
          settings={settings}
        />
      </>
    );
  if (work.wrapupDue && wrapupItem)
    return (
      <>
        {announcement}
        <WrapupScreen
          key={wrapupItem.id}
          caller={wrapupItem.who}
          chat={wrapupItem.kind === 'chat'}
          more={work.wrapupCount - 1}
          policy={wrapupItem.policy}
          pending={work.pending}
          onSave={(outcome, note, timedOut) => work.wrapup(outcome, note, timedOut)}
          loadChoices={loadChoices}
          error={work.error}
          onHangup={wrapupNeedsHangup(screen) ? () => void device.run('hangup') : undefined}
        />
      </>
    );
  return (
    <>
      {announcement}
      <div className="dpd-app">
        <header className="dpd-header">
          <img src="./icon-192.png" width="32" height="32" alt="" />
          <h1>{t('app.title')}</h1>
          <p title={user.name}>{user.name}</p>
        </header>
        <main className="dpd-main">
          {view === 'phone' &&
          tabs.some(([name]) => name === 'work') &&
          work.lease.phase === 'standby' &&
          work.lease.holder?.takeoverable ? (
            <div className="dpd-confirm" role="status">
              <p>{t('work.lapsedBanner', { count: work.lease.holder.wrapupCount ?? 0 })}</p>
              <Button variant="primary" onPress={() => setView('work')}>
                {t('work.lapsedBannerAction')}
              </Button>
            </div>
          ) : null}
          {view === 'phone' ? (
            snapshot ? (
              <Home
                device={device}
                snapshot={snapshot}
                deviceLabel={boot.deviceLabel}
                agent={user.agent}
              />
            ) : (
              <Connecting />
            )
          ) : view === 'work' ? (
            <WorkTab work={work} />
          ) : view === 'recents' ? (
            <Recents log={device.log} />
          ) : (
            <Settings
              boot={boot}
              user={user}
              settings={settings}
              onSignOut={() => void device.signOut()}
            />
          )}
        </main>
        <nav className="dpd-nav" aria-label={t('nav.label')}>
          {tabs.map(([name, icon]) => (
            <button
              type="button"
              key={name}
              ref={view === name ? currentTab : undefined}
              aria-current={view === name ? 'page' : undefined}
              onClick={() => setView(name)}
            >
              <span className="dpd-nav-icon">
                <Icon name={icon} size={22} />
              </span>
              <span>{t(`nav.${name}`)}</span>
            </button>
          ))}
        </nav>
      </div>
    </>
  );
}

export function App(props: { boot: BootInfo; onSettings(settings: AppSettings): void }) {
  const { boot, onSettings } = props;
  const { t } = useTranslation();
  const [user, setUser] = useState<SessionUser | null>(boot.user);
  const [settings, setSettings] = useState(boot.settings);

  useEffect(() => {
    const offSession = bridge.onSession(setUser);
    const offSettings = bridge.onSettings((next) => {
      setSettings(next);
      onSettings(next);
    });
    return () => {
      offSession();
      offSettings();
    };
  }, [onSettings]);

  if (!boot.config.ok)
    return (
      <Welcome title={t('notConfigured.title')}>
        <p className="dpd-hint" role="alert">
          {t(`notConfigured.${boot.config.reason}`)}
        </p>
      </Welcome>
    );
  if (!user) return <SignIn host={boot.config.apiHost} settings={settings} />;
  return (
    <Phone
      key={user.username}
      boot={boot}
      hubUrl={boot.config.hubUrl}
      apiUrl={boot.config.apiUrl}
      user={user}
      settings={settings}
    />
  );
}
