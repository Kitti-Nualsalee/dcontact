import { clearPhoneCallNotifications, onPushTokenChange, pushToken } from './push';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Text,
  Vibration,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { I18nextProvider, useTranslation } from 'react-i18next';
import {
  DeviceClient,
  type DeviceSnapshot,
  type SocketLike,
} from '../../../packages/device-protocol/src/client';
import { signIn } from './auth';
import { callContext, CallMatcher, ringingContext } from './call-context';
import { useCallCustomer } from './use-call-customer';
import {
  addRecord,
  CallTracker,
  CALL_LOG_LIMIT,
  unseenMissed,
  type CallPeer,
  type CallRecord,
} from '../../../packages/device-protocol/src/call-log';
import { i18n } from './i18n';
import { microphoneState } from './microphone';
import { palettes, signal } from './palette';
import type { Preferences } from './preferences';
import { CallScreen } from './screens/call-screen';
import { HomeTab } from './screens/home';
import { PhoneTab } from './screens/phone-tab';
import { SettingsTab } from './screens/settings';
import { WorkTab, type DialBlock } from './screens/work-tab';
import { stateTone, WorkCard, WorkCardChecking } from './screens/work-card';
import { WrapupCallback } from './screens/callback-sheet';
import { WrapupScreen } from './screens/wrapup-screen';
import { MobileSession, type SessionUser } from './session';
import {
  hubUrl,
  parseSetupCode,
  setupHosts,
  type MobileSetup,
  type SetupError,
} from './setup-code';
import { MobileSipTransport } from './sip-transport';
import { MobileStorage } from './storage';
import { useTasks } from './use-tasks';
import { useWork } from './use-work';
import { Icon, type IconName } from './ui/icons';
import {
  Avatar,
  Button,
  Card,
  EmptyState,
  font,
  initials,
  ThemeContext,
  usePalette,
} from './ui/kit';

const APP_VERSION = Constants.expoConfig?.version ?? '0.0.0';
/** dev builds accept a plain-http loopback server (the emulator reaches the Mac through `adb reverse`) */
const ALLOW_INSECURE_LOOPBACK =
  __DEV__ || Constants.expoConfig?.extra?.allowInsecureLoopback === true;
/** the phone model tells two phones of one Agent apart in Workspace; it names a product, not a person */
const DEVICE_LABEL = `D-Phone ${String(
  (Platform.constants as { Model?: string }).Model ?? 'Android',
)}`.slice(0, 80);
const KEEP_AWAKE_TAG = 'dphone-line';

const storage = new MobileStorage();
const tokenListeners = new Set<(accessToken: string) => void>();
/** the link that opened the app is handled once, not again when the setup screen comes back */
let initialLinkHandled = false;

/** TalkBack does not read a message that just appeared, so say it */
function useAnnounce(message: string | undefined) {
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
}

function Paragraph(props: { children: ReactNode; strong?: boolean; tone?: 'muted' | 'danger' }) {
  const c = usePalette();
  return (
    <Text
      style={{
        fontSize: font.md,
        lineHeight: 24,
        fontWeight: props.strong ? '600' : '400',
        color: props.tone === 'muted' ? c.muted : props.tone === 'danger' ? c.danger : c.text,
      }}
    >
      {props.children}
    </Text>
  );
}

function CardTitle(props: { children: string }) {
  const c = usePalette();
  return (
    <Text
      accessibilityRole="header"
      style={{ fontSize: font.lg, fontWeight: '600', color: c.text }}
    >
      {props.children}
    </Text>
  );
}

// --- setup: QR from Workspace, or a setup link ---

function Setup(props: { onSetup(setup: MobileSetup): void }) {
  const { t } = useTranslation();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<SetupError>();
  const [candidate, setCandidate] = useState<MobileSetup>();
  const [cameraRefused, setCameraRefused] = useState(false);
  const handled = useRef(false);
  useAnnounce(error ? t(`setup.error.${error}`) : undefined);
  useAnnounce(cameraRefused ? t('setup.cameraDenied') : undefined);

  const accept = useCallback((text: string) => {
    const result = parseSetupCode(text, ALLOW_INSECURE_LOOPBACK);
    if (result.ok) {
      setError(undefined);
      setCandidate(result.setup);
    } else setError(result.reason);
  }, []);

  // `app.dcontact.dphone://setup?c=<code>` carries the same code as the QR (for a phone without a camera)
  useEffect(() => {
    const open = (url: string | null | undefined) => {
      if (!url) return;
      try {
        const parsed = new URL(url);
        const code = parsed.searchParams.get('c');
        if (parsed.host === 'setup' && code) accept(code);
      } catch {
        // not a setup link
      }
    };
    if (!initialLinkHandled) {
      initialLinkHandled = true;
      void Linking.getInitialURL().then(open);
    }
    const subscription = Linking.addEventListener('url', (event) => open(event.url));
    return () => subscription.remove();
  }, [accept]);

  if (candidate) {
    // a QR or link can point anywhere: the Agent confirms the server before any sign-in page opens
    return (
      <Card>
        <CardTitle>{t('setup.confirmTitle')}</CardTitle>
        <Paragraph>
          {t('setup.confirmBody', {
            host: setupHosts(candidate).api,
            username: candidate.username,
          })}
        </Paragraph>
        {/* the password is typed on this host, so it is named on its own line */}
        <Paragraph strong>
          {t('setup.confirmSignIn', { host: setupHosts(candidate).signIn })}
        </Paragraph>
        <View style={styles.actions}>
          <Button
            variant="primary"
            label={t('setup.confirm')}
            onPress={() => props.onSetup(candidate)}
          />
          <Button
            variant="ghost"
            label={t('setup.cancel')}
            onPress={() => setCandidate(undefined)}
          />
        </View>
      </Card>
    );
  }

  if (scanning && permission?.granted) {
    return (
      <View style={{ gap: 12 }}>
        <View style={styles.scanner}>
          <CameraView
            style={StyleSheet.absoluteFill}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={(scan) => {
              if (handled.current) return;
              handled.current = true;
              setScanning(false);
              accept(scan.data);
            }}
          />
        </View>
        <Paragraph>{t('setup.scanning')}</Paragraph>
        <Button label={t('setup.cancel')} onPress={() => setScanning(false)} />
      </View>
    );
  }

  return (
    <Card>
      <CardTitle>{t('setup.title')}</CardTitle>
      <Paragraph tone="muted">{t('setup.description')}</Paragraph>
      <Button
        variant="primary"
        label={t('setup.scan')}
        onPress={async () => {
          const granted = permission?.granted || (await requestPermission()).granted;
          setCameraRefused(!granted);
          if (!granted) return;
          handled.current = false;
          setScanning(true);
        }}
      />
      {cameraRefused || (permission && !permission.granted && !permission.canAskAgain) ? (
        <>
          <Paragraph tone="danger">{t('setup.cameraDenied')}</Paragraph>
          <Button label={t('setup.openSettings')} onPress={() => void Linking.openSettings()} />
        </>
      ) : null}
      {error ? <Paragraph tone="danger">{t(`setup.error.${error}`)}</Paragraph> : null}
    </Card>
  );
}

function SignIn(props: {
  setup: MobileSetup;
  session: MobileSession;
  /** the sign-in ended during the last call */
  ended: boolean;
  onChange(): void;
}) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useAnnounce(failed ? t('signIn.failed') : undefined);
  useAnnounce(props.ended ? t('signIn.ended') : undefined);
  return (
    <Card>
      <CardTitle>{t('signIn.title')}</CardTitle>
      {props.ended ? <Paragraph strong>{t('signIn.ended')}</Paragraph> : null}
      <Paragraph>
        {t('signIn.description', {
          username: props.setup.username,
          host: setupHosts(props.setup).signIn,
        })}
      </Paragraph>
      <View style={styles.actions}>
        <Button
          variant="primary"
          disabled={pending}
          label={pending ? t('signIn.pending') : t('signIn.button')}
          onPress={async () => {
            setPending(true);
            setFailed(false);
            const result = await signIn(props.session, props.setup).catch(() => 'failed' as const);
            setPending(false);
            if (result === 'failed') setFailed(true);
          }}
        />
        <Button variant="ghost" label={t('signIn.change')} onPress={props.onChange} />
      </View>
      {failed ? <Paragraph tone="danger">{t('signIn.failed')}</Paragraph> : null}
    </Card>
  );
}

// --- the phone itself ---

const NOTICES = ['NO_RINGING_CALL', 'NO_CALL', 'MICROPHONE_NOT_READY', 'SIP_FAILED'] as const;
type Tab = 'home' | 'chat' | 'phone' | 'work' | 'settings';
const TABS: { id: Tab; icon: IconName }[] = [
  { id: 'home', icon: 'home' },
  { id: 'chat', icon: 'chat' },
  { id: 'phone', icon: 'phone' },
  { id: 'work', icon: 'work' },
  { id: 'settings', icon: 'settings' },
];

function BottomNav(props: {
  tab: Tab;
  /** a Phone-only user (#1112) has no customer work tab */
  agent: boolean;
  onTab(tab: Tab): void;
  badges: Partial<Record<Tab, number>>;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: 'row',
        paddingHorizontal: 4,
        paddingTop: 8,
        paddingBottom: 10,
        borderTopWidth: 1,
        borderTopColor: c.line,
        backgroundColor: c.nav,
      }}
    >
      {TABS.filter((item) => props.agent || item.id !== 'work').map((item) => {
        const selected = item.id === props.tab;
        const badge = props.badges[item.id] ?? 0;
        const label = t(`tabs.${item.id}`);
        return (
          <Pressable
            key={item.id}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={badge ? t('tabs.withBadge', { label, count: badge }) : label}
            onPress={() => props.onTab(item.id)}
            style={{
              flex: 1,
              minHeight: 56,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 4,
            }}
          >
            <View
              style={{
                width: 52,
                height: 32,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {/* its own view, mounted on selection: Android dropped the rounding when only the colour changed */}
              {selected ? (
                <View
                  style={{
                    position: 'absolute',
                    top: 0,
                    right: 0,
                    bottom: 0,
                    left: 0,
                    borderRadius: 16,
                    backgroundColor: c.tabPill,
                  }}
                />
              ) : null}
              <Icon name={item.icon} color={selected ? c.accent : c.muted} />
              {badge ? (
                <View
                  style={{
                    position: 'absolute',
                    top: -2,
                    right: 2,
                    minWidth: 18,
                    height: 18,
                    paddingHorizontal: 4,
                    borderRadius: 9,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: signal.badge,
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: '700', color: signal.onSignal }}>
                    {badge > 99 ? '99+' : badge}
                  </Text>
                </View>
              ) : null}
            </View>
            {/* TalkBack reads the full name from the tab; the label stops growing before it cuts words */}
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={1.3}
              style={{
                fontSize: 12,
                fontWeight: selected ? '600' : '500',
                color: selected ? c.accent : c.muted,
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function Phone(props: {
  setup: MobileSetup;
  session: MobileSession;
  user: SessionUser;
  /** #1187: Keycloak ended the sign-in during the call in hand */
  signInEnded: boolean;
  preferences: Preferences;
  onPreferences(next: Preferences): void;
  onChangeSetup(): void;
}) {
  const { t } = useTranslation();
  const c = usePalette();
  const { setup, session, user } = props;
  const client = useRef<DeviceClient | undefined>(undefined);
  const sipRef = useRef<MobileSipTransport | undefined>(undefined);
  const peerRef = useRef<CallPeer | undefined>(undefined);
  const vibrateRef = useRef(props.preferences.vibrate);
  vibrateRef.current = props.preferences.vibrate;
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>();
  const [notice, setNotice] = useState<string>();
  const [generation, setGeneration] = useState(0);
  const [peer, setPeer] = useState<CallPeer>();
  /** the call is one of the user's own Phone number, not customer work */
  const [phoneCall, setPhoneCall] = useState(false);
  const [log, setLog] = useState<CallRecord[]>([]);
  // the log lives in refs too: device callbacks and the stored-log load must not race a clear
  const logRef = useRef<CallRecord[]>([]);
  const logLoaded = useRef(false);
  const logCleared = useRef(false);
  const leaving = useRef(false);
  const [tab, setTab] = useState<Tab>('home');
  /** #1112: this phone gave the Hub a push token, so a Phone call can wake it */
  const [wakeable, setWakeable] = useState(false);
  const [seenAt, setSeenAt] = useState(() => Date.now());
  // taking work on this phone (#1115): the lease, this phone as its voice device, state and wrap-up
  const work = useWork({
    enabled: user.agent,
    apiUrl: setup.apiUrl,
    session,
    device: snapshot,
    ownLease: {
      load: () => storage.lastLease(setup.apiUrl, user.username),
      save: (leaseId) => storage.saveLastLease(setup.apiUrl, user.username, leaseId),
    },
  });
  // a user with the role but no Agent on the server has a Phone line and no customer work
  const agent = user.agent && !work.noAgent;
  // the work card and tab wait for the server's answer: they must not show and then vanish
  const workShown = agent && work.agentKnown;
  useEffect(() => {
    if (!agent && tab === 'work') setTab('home');
  }, [agent, tab]);
  const tasks = useTasks({
    apiUrl: setup.apiUrl,
    session,
    active: agent && tab === 'work',
  });
  // calling rings this phone first: it must hold the work, be available and have nothing in hand
  const dialBlock: DialBlock =
    work.lease.phase !== 'held'
      ? 'notHere'
      : work.snapshot?.state !== 'AVAILABLE' || work.snapshot.interaction
        ? 'notReady'
        : undefined;
  // who the call in hand is with; a snapshot still on the call before says nothing about this one
  const inHand = work.snapshot?.interaction;
  const [matcher] = useState(() => new CallMatcher());
  const match = matcher.update(snapshot?.call ?? 'IDLE', inHand, tasks.dialed, Date.now());
  // the Cus360 customer of the work in hand, where the tenant lets the phone read it
  const customer = useCallCustomer({
    apiUrl: setup.apiUrl,
    session,
    interactionId: inHand?.id,
    leaseId: work.lease.phase === 'held' ? work.lease.lease.leaseId : undefined,
  });
  const context = inHand
    ? callContext(inHand, match.dialed, t('work.customerHidden'), customer)
    : undefined;
  const workRef = useRef(work);
  workRef.current = work;
  useEffect(() => {
    const onToken = (token: string) => workRef.current.tokenRefreshed(token);
    tokenListeners.add(onToken);
    return () => {
      tokenListeners.delete(onToken);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void storage.callLog(setup.apiUrl, user.username).then((stored) => {
      if (cancelled) return;
      logLoaded.current = true;
      // a call that ended before the stored log arrived stays on top; a clear in the meantime wins
      const merged = logCleared.current
        ? logRef.current
        : [...logRef.current, ...stored].slice(0, CALL_LOG_LIMIT);
      logRef.current = merged;
      setLog(merged);
      if (merged.length > 0) storage.saveCallLog(setup.apiUrl, user.username, merged);
    });
    return () => {
      cancelled = true;
    };
  }, [setup.apiUrl, user.username]);

  useEffect(() => {
    let device: DeviceClient | undefined;
    let cancelled = false;
    const tracker = new CallTracker();
    // after unmount (the session ended) a call closed by stop() is not written back
    const record = (finished: CallRecord) => {
      if (cancelled) return;
      const updated = addRecord(logRef.current, finished);
      logRef.current = updated;
      setLog(updated);
      if (logLoaded.current) storage.saveCallLog(setup.apiUrl, user.username, updated);
    };
    const sip = new MobileSipTransport({
      ringing: (caller, kind) => {
        peerRef.current = caller;
        setPeer(caller);
        setPhoneCall(kind.phone);
        device?.sipRinging();
      },
      established: () => device?.sipEstablished(),
      ended: () => device?.sipEnded(),
      declined: () => tracker.markDeclined(),
      lost: () => device?.sipLost(),
    });
    sipRef.current = sip;
    void storage.deviceId(setup.apiUrl, user.username).then((deviceId) => {
      if (cancelled) return;
      device = new DeviceClient({
        hubUrl: hubUrl(setup.apiUrl),
        accessToken: (options) => session.accessToken(options),
        deviceId: deviceId ?? undefined,
        onDeviceId: (id) => storage.setDeviceId(setup.apiUrl, user.username, id),
        label: DEVICE_LABEL,
        appVersion: APP_VERSION,
        kind: 'mobile',
        // keypad tones go out as SIP INFO: the Hub then has FreeSWITCH accept INFO DTMF on the leg to this phone
        capabilities: ['sip', 'mute', 'dtmf-info'],
        // Hermes has no crypto.randomUUID
        randomId: () => Crypto.randomUUID(),
        sip,
        microphone: () => microphoneState(false),
        // React Native's WebSocket has the SocketLike shape; its handler types are just narrower
        openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
        onChange: (next) => {
          setSnapshot(next);
          const finished = tracker.observe(next.call, Date.now(), peerRef.current);
          if (finished) {
            peerRef.current = undefined;
            record(finished);
          }
          // after the record: a session lost during the call ends here, and its call history with it
          session.callChanged(next.call !== 'IDLE');
          if (next.call === 'RINGING' && vibrateRef.current)
            Vibration.vibrate([0, 800, 1200], true);
          else Vibration.cancel();
          // the line only lives while the app is on screen in this round: keep the screen on while attached
          if (next.attached) void activateKeepAwakeAsync(KEEP_AWAKE_TAG);
          else void deactivateKeepAwake(KEEP_AWAKE_TAG);
        },
      });
      client.current = device;
      setSnapshot(device.snapshot());
      device.start();
      void microphoneState(true).then(() => device?.refreshMicrophone());
      // #1112: the token that wakes this phone for a Phone call while the app is in the background
      void pushToken().then((token) => {
        if (cancelled) return;
        device?.setPushToken(token);
        setWakeable(token !== null);
      });
      // the app is open now: a notification that brought it here has done its job
      void clearPhoneCallNotifications();
    });
    const stopPushTokens = onPushTokenChange((token) => device?.setPushToken(token));
    // hand each refreshed token to the Hub before the old one expires
    const onToken = (token: string) => device?.tokenRefreshed(token);
    tokenListeners.add(onToken);
    return () => {
      stopPushTokens();
      tokenListeners.delete(onToken);
      cancelled = true;
      Vibration.cancel();
      void deactivateKeepAwake(KEEP_AWAKE_TAG);
      if (client.current === device) client.current = undefined;
      if (sipRef.current === sip) sipRef.current = undefined;
      void device?.stop();
    };
  }, [setup, session, user.username, generation]);

  // This round cannot ring a phone in the background, so leaving the app releases the line: the Hub sees the
  // device go and the server takes the Agent out of AVAILABLE, rather than routing calls nobody can answer.
  // A call in progress keeps going. Coming back connects and registers again.
  useEffect(() => {
    let paused = false;
    const subscription = AppState.addEventListener('change', (state) => {
      const device = client.current;
      if (!device) return;
      if (state === 'background' && device.snapshot().call === 'IDLE') {
        paused = true;
        void device.stop();
      } else if (state === 'active') {
        // back on screen (often from the call notification): its ringing has done its job
        void clearPhoneCallNotifications();
        if (paused) {
          paused = false;
          device.start();
        }
        void device.refreshMicrophone();
      }
    });
    return () => subscription.remove();
  }, []);

  const run = async (action: 'accept' | 'decline' | 'hangup' | 'mute') => {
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
  };

  const forgetHistory = () => {
    logCleared.current = true;
    logRef.current = [];
    setLog([]);
    storage.saveCallLog(setup.apiUrl, user.username, null);
  };

  /** stops the line, then forgets the history; a second press while stop() runs is ignored */
  const leave = async (then: () => Promise<void> | void) => {
    if (leaving.current) return;
    leaving.current = true;
    // give the work session back first (when idle) so Workspace or another phone can take it at once
    await work.close().catch(() => undefined);
    // #1112: nobody is signed in here any more: this phone must not be woken for the user's Phone calls
    client.current?.setPushToken(null);
    await (client.current?.stop() ?? Promise.resolve()).catch(() => undefined);
    // call history on the phone names customers: it does not outlive the session
    forgetHistory();
    await then();
  };

  const signOut = () => leave(() => session.logout());

  const retry = () => {
    if (snapshot?.stopReason === 'REVOKED') {
      storage.setDeviceId(setup.apiUrl, user.username, null);
      setGeneration((value) => value + 1);
      return;
    }
    client.current?.start();
  };

  const noticeKey = NOTICES.find((key) => key === notice);
  const noticeText = notice ? t(`call.failed.${noticeKey ?? 'SIP_FAILED'}`) : undefined;
  useAnnounce(noticeText);
  useAnnounce(props.signInEnded ? t('call.signInEnded') : undefined);

  if (!snapshot)
    return (
      <ActivityIndicator
        color={c.accent}
        accessibilityLabel={t('app.loading')}
        style={{ flex: 1 }}
      />
    );

  if (snapshot.call === 'RINGING' || snapshot.call === 'ACTIVE')
    return (
      <CallScreen
        call={snapshot.call}
        peer={peer}
        context={
          // a call of the user's own Phone number is never about the customer work in hand
          match.fresh && !phoneCall
            ? context
            : ringingContext(peer, match.unused, t('work.customerHidden'), Date.now())
        }
        muted={snapshot.muted}
        notice={noticeText}
        signInEnded={props.signInEnded}
        onAccept={() => void run('accept')}
        onDecline={() => void run('decline')}
        onHangUp={() => void run('hangup')}
        onMute={() => void run('mute')}
        wrapupHere={work.lease.phase === 'held'}
        phoneLine={!snapshot.attached}
        onDtmf={async (tone) => {
          const sip = sipRef.current;
          if (!sip) return false;
          return sip.sendDtmf(tone).then(
            () => true,
            () => false,
          );
        }}
      />
    );

  const waiting = work.snapshot?.interaction;
  if (work.wrapupDue && waiting)
    return (
      <WrapupScreen
        key={waiting.id}
        caller={waiting.caller}
        context={context}
        policy={waiting.wrapupPolicy}
        pending={work.pending}
        onSave={work.wrapup}
        onUnsaved={(note) =>
          Alert.alert(t('wrapup.unsavedTitle'), `${t('wrapup.unsavedBody')}\n\n${note}`, [
            {
              text: t('wrapup.unsavedShare'),
              onPress: () => void Share.share({ message: note }).catch(() => undefined),
            },
            { text: t('wrapup.unsavedClose'), style: 'cancel' },
          ])
        }
        loadChoices={() => work.dispositionChoices(waiting.id)}
        callback={
          work.snapshot?.features.callbacks ? (
            <WrapupCallback interactionId={waiting.id} caller={waiting.caller} tasks={tasks} />
          ) : null
        }
        error={work.error}
      />
    );

  const missed = unseenMissed(log, seenAt);
  const openTab = (next: Tab) => {
    if (next === 'phone' || tab === 'phone') setSeenAt(Date.now());
    setTab(next);
  };
  const other = props.preferences.theme === 'dark' ? 'light' : 'dark';

  return (
    <View style={{ flex: 1 }}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 20,
          paddingTop: 16,
          paddingBottom: 10,
        }}
      >
        <Avatar
          text={initials(user.name)}
          dot={work.lease.phase === 'held' ? stateTone(work.snapshot?.state) : undefined}
        />
        <View style={{ flex: 1 }}>
          <Text
            accessibilityRole="header"
            style={{ fontSize: font.display - 2, fontWeight: '700', color: c.text }}
          >
            {tab === 'home' ? t('app.title') : t(`tabs.${tab}`)}
          </Text>
          {tab === 'home' ? (
            <Text numberOfLines={1} style={{ fontSize: font.base, color: c.muted }}>
              {user.name}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('header.switchTheme', { theme: t(`settings.themes.${other}`) })}
          onPress={() => props.onPreferences({ ...props.preferences, theme: other })}
          style={{
            width: 48,
            height: 48,
            borderRadius: 24,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: c.surface,
          }}
        >
          <Icon name="theme" color={c.accent} />
        </Pressable>
      </View>
      <ScrollView
        key={tab}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24, gap: 14 }}
      >
        {tab === 'home' && workShown ? <WorkCard work={work} /> : null}
        {tab === 'home' && agent && !work.agentKnown ? <WorkCardChecking /> : null}
        {tab === 'home' ? (
          <HomeTab
            workingHere={work.lease.phase === 'held'}
            agent={workShown}
            phoneOnly={!agent}
            wakeable={wakeable}
            snapshot={snapshot}
            deviceLabel={DEVICE_LABEL}
            log={log}
            actions={{
              signInAgain: () => void signOut(),
              retry,
              allowMicrophone: () =>
                void microphoneState(true).then(() => client.current?.refreshMicrophone()),
            }}
          />
        ) : null}
        {tab === 'chat' ? (
          <EmptyState icon="chat" title={t('chat.title')} body={t('chat.body')} />
        ) : null}
        {tab === 'phone' ? <PhoneTab log={log} /> : null}
        {tab === 'work' && workShown ? <WorkTab tasks={tasks} block={dialBlock} /> : null}
        {tab === 'settings' ? (
          <SettingsTab
            user={user}
            preferences={props.preferences}
            onPreferences={props.onPreferences}
            deviceLabel={DEVICE_LABEL}
            server={setupHosts(setup).api}
            signInHost={setupHosts(setup).signIn}
            version={APP_VERSION}
            historyCount={log.length}
            onClearHistory={forgetHistory}
            onChangeSetup={() => void leave(props.onChangeSetup)}
            onSignOut={() => void signOut()}
          />
        ) : null}
      </ScrollView>
      <BottomNav
        tab={tab}
        agent={workShown}
        onTab={openTab}
        badges={{ phone: tab === 'phone' ? 0 : missed }}
      />
    </View>
  );
}

// --- root ---

function Shell(props: { children: ReactNode }) {
  const c = usePalette();
  return (
    <ScrollView
      contentContainerStyle={{ padding: 20, gap: 20 }}
      keyboardShouldPersistTaps="handled"
    >
      <View style={{ gap: 4, paddingTop: 12 }}>
        <Text
          accessibilityRole="header"
          style={{ fontSize: font.display, fontWeight: '700', color: c.text }}
        >
          {i18n.t('app.title')}
        </Text>
        <Text style={{ fontSize: font.md, color: c.muted }}>{i18n.t('app.subtitle')}</Text>
      </View>
      {props.children}
    </ScrollView>
  );
}

function Root() {
  const [loaded, setLoaded] = useState(false);
  const [setup, setSetup] = useState<MobileSetup>();
  const [session, setSession] = useState<MobileSession>();
  const [user, setUser] = useState<SessionUser>();
  const [signInEnded, setSignInEnded] = useState(false);
  const [preferences, setPreferences] = useState<Preferences>(() => storage.preferences());
  const palette = palettes[preferences.theme];

  const open = useCallback(async (next: MobileSetup | undefined) => {
    setSetup(next);
    setUser(undefined);
    setSignInEnded(false);
    if (!next) {
      setSession(undefined);
      return;
    }
    let signedInAs: string | undefined;
    const created = new MobileSession({
      issuer: next.oidcIssuer,
      clientId: next.oidcClientId,
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }),
      store: storage.tokens(next),
      onSession: (signedIn) => {
        // however the session ends (sign-out, refused refresh, account closed), its call history goes with it
        if (!signedIn && signedInAs) storage.saveCallLog(next.apiUrl, signedInAs, null);
        signedInAs = signedIn?.username;
        // kept after the call: the sign-in page that follows says why it is there
        if (signedIn) setSignInEnded(false);
        setUser(signedIn);
      },
      onLostDuringCall: () => setSignInEnded(true),
      onAccessToken: (token) => tokenListeners.forEach((listener) => listener(token)),
    });
    setSession(created);
    await created.restore();
  }, []);

  useEffect(() => {
    void storage.load(ALLOW_INSECURE_LOOPBACK).then(async () => {
      const stored = storage.preferences();
      setPreferences(stored);
      await i18n.changeLanguage(stored.locale);
      await open(storage.setup());
      setLoaded(true);
    });
  }, [open]);

  const changePreferences = (next: Preferences) => {
    setPreferences(next);
    storage.savePreferences(next);
    if (next.locale !== i18n.language) void i18n.changeLanguage(next.locale);
  };

  const forgetSetup = (current: MobileSession, currentSetup: MobileSetup) => {
    // the history of the account the QR named goes too, also when nobody is signed in right now
    storage.saveCallLog(currentSetup.apiUrl, currentSetup.username, null);
    // revoke and forget this server's session before another server can be set up
    void current.logout().finally(() => {
      storage.saveSetup(undefined);
      void open(undefined);
    });
  };

  return (
    <ThemeContext.Provider value={palette}>
      <StatusBar barStyle={palette.statusBar === 'light' ? 'light-content' : 'dark-content'} />
      <SafeAreaView style={{ flex: 1, backgroundColor: palette.bg }}>
        {!loaded ? (
          <ActivityIndicator
            color={palette.accent}
            accessibilityLabel={i18n.t('app.loading')}
            style={{ flex: 1 }}
          />
        ) : !setup || !session ? (
          <Shell>
            <Setup
              onSetup={(next) => {
                storage.saveSetup(next);
                void open(next);
              }}
            />
          </Shell>
        ) : !user ? (
          <Shell>
            <SignIn
              setup={setup}
              session={session}
              ended={signInEnded}
              onChange={() => forgetSetup(session, setup)}
            />
          </Shell>
        ) : (
          <Phone
            key={user.username}
            setup={setup}
            session={session}
            user={user}
            signInEnded={signInEnded}
            preferences={preferences}
            onPreferences={changePreferences}
            onChangeSetup={() => forgetSetup(session, setup)}
          />
        )}
      </SafeAreaView>
    </ThemeContext.Provider>
  );
}

export function App() {
  return (
    <SafeAreaProvider>
      <I18nextProvider i18n={i18n}>
        <Root />
      </I18nextProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  // the camera keeps a usable size; the instructions sit below it, never on top
  scanner: { minHeight: 320, aspectRatio: 1, borderRadius: 20, overflow: 'hidden' },
});
