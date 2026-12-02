import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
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
import { i18n, type Locale } from './i18n';
import { microphoneState } from './microphone';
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
import { color, display, radius, space, text, touch } from './theme';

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

// --- small building blocks ---

function Button(props: {
  label: string;
  onPress(): void;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  /** an on/off control (TalkBack reads it as a switch) */
  toggled?: boolean;
  /** one choice of a group (TalkBack reads it as a radio button) */
  chosen?: boolean;
}) {
  const variant = props.variant ?? 'secondary';
  const pressed = props.toggled ?? props.chosen;
  return (
    <Pressable
      accessibilityRole={
        props.toggled !== undefined ? 'switch' : props.chosen !== undefined ? 'radio' : 'button'
      }
      accessibilityState={{
        disabled: props.disabled === true,
        ...(pressed === undefined ? {} : { checked: pressed }),
      }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed: down }) => [
        styles.button,
        styles[`button_${variant}`],
        pressed ? styles.button_pressed : null,
        down ? styles.button_down : null,
        props.disabled ? styles.button_disabled : null,
      ]}
    >
      <Text style={[styles.buttonText, styles[`buttonText_${variant}`]]}>{props.label}</Text>
    </Pressable>
  );
}

function Card(props: { children: ReactNode; tone?: 'ringing' }) {
  return (
    <View style={[styles.card, props.tone === 'ringing' ? styles.cardRinging : null]}>
      {props.children}
    </View>
  );
}

type Tone = 'ok' | 'warn' | 'bad' | 'idle';

function StatusRow(props: { label: string; text: string; tone: Tone; children?: ReactNode }) {
  return (
    <View style={styles.row}>
      {/* one stop for label and value; the buttons below stay separate stops for TalkBack */}
      <View accessible accessibilityLabel={`${props.label}: ${props.text}`}>
        <Text style={styles.rowLabel}>{props.label}</Text>
        <View style={styles.rowValue}>
          <View style={[styles.dot, styles[`dot_${props.tone}`]]} />
          <Text style={styles.rowText}>{props.text}</Text>
        </View>
      </View>
      {props.children}
    </View>
  );
}

function Header(props: { user?: SessionUser; action?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <View style={styles.header}>
      <View style={styles.headerText}>
        <Text style={styles.title} accessibilityRole="header">
          {t('app.title')}
        </Text>
        <Text style={styles.subtitle}>{props.user ? props.user.name : t('app.subtitle')}</Text>
      </View>
      {props.action}
    </View>
  );
}

function LanguageSwitch() {
  const { t, i18n: active } = useTranslation();
  return (
    <View
      style={styles.languages}
      accessibilityRole="radiogroup"
      accessibilityLabel={t('settings.language')}
    >
      {(['th', 'en'] as Locale[]).map((locale) => (
        <Button
          key={locale}
          label={t(`languages.${locale}`)}
          variant={active.language === locale ? 'secondary' : 'ghost'}
          chosen={active.language === locale}
          onPress={() => void active.changeLanguage(locale)}
        />
      ))}
    </View>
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
        <Text style={styles.cardTitle} accessibilityRole="header">
          {t('setup.confirmTitle')}
        </Text>
        <Text style={styles.body}>
          {t('setup.confirmBody', {
            host: setupHosts(candidate).api,
            username: candidate.username,
          })}
        </Text>
        {/* the password is typed on this host, so it is named on its own line */}
        <Text style={styles.bodyStrong}>
          {t('setup.confirmSignIn', { host: setupHosts(candidate).signIn })}
        </Text>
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
      <View style={styles.scannerCard}>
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
        <Text style={styles.body}>{t('setup.scanning')}</Text>
        <Button label={t('setup.cancel')} onPress={() => setScanning(false)} />
      </View>
    );
  }

  return (
    <Card>
      <Text style={styles.cardTitle} accessibilityRole="header">
        {t('setup.title')}
      </Text>
      <Text style={styles.body}>{t('setup.description')}</Text>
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
          <Text style={styles.error}>{t('setup.cameraDenied')}</Text>
          <Button label={t('setup.openSettings')} onPress={() => void Linking.openSettings()} />
        </>
      ) : null}
      {error ? <Text style={styles.error}>{t(`setup.error.${error}`)}</Text> : null}
    </Card>
  );
}

function SignIn(props: { setup: MobileSetup; session: MobileSession; onChange(): void }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useAnnounce(failed ? t('signIn.failed') : undefined);
  return (
    <Card>
      <Text style={styles.cardTitle} accessibilityRole="header">
        {t('signIn.title')}
      </Text>
      <Text style={styles.body}>
        {t('signIn.description', {
          username: props.setup.username,
          host: setupHosts(props.setup).signIn,
        })}
      </Text>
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
      {failed ? <Text style={styles.error}>{t('signIn.failed')}</Text> : null}
    </Card>
  );
}

// --- the phone itself ---

const NOTICES = ['NO_RINGING_CALL', 'NO_CALL', 'MICROPHONE_NOT_READY', 'SIP_FAILED'] as const;

function Phone(props: { setup: MobileSetup; session: MobileSession; user: SessionUser }) {
  const { t } = useTranslation();
  const { setup, session, user } = props;
  const client = useRef<DeviceClient | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>();
  const [notice, setNotice] = useState<string>();
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let device: DeviceClient | undefined;
    let cancelled = false;
    const sip = new MobileSipTransport({
      ringing: () => device?.sipRinging(),
      established: () => device?.sipEstablished(),
      ended: () => device?.sipEnded(),
      lost: () => device?.sipLost(),
    });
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
        // Hermes has no crypto.randomUUID
        randomId: () => Crypto.randomUUID(),
        sip,
        microphone: () => microphoneState(false),
        // React Native's WebSocket has the SocketLike shape; its handler types are just narrower
        openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
        onChange: (next) => {
          setSnapshot(next);
          if (next.call === 'RINGING') Vibration.vibrate([0, 800, 1200], true);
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
    });
    // hand each refreshed token to the Hub before the old one expires
    const onToken = (token: string) => device?.tokenRefreshed(token);
    tokenListeners.add(onToken);
    return () => {
      tokenListeners.delete(onToken);
      cancelled = true;
      Vibration.cancel();
      void deactivateKeepAwake(KEEP_AWAKE_TAG);
      if (client.current === device) client.current = undefined;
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

  const signOut = async () => {
    await client.current?.stop();
    await session.logout();
  };

  const retry = () => {
    if (snapshot?.stopReason === 'REVOKED') {
      storage.setDeviceId(setup.apiUrl, user.username, null);
      setGeneration((value) => value + 1);
      return;
    }
    client.current?.start();
  };

  const noticeKey = NOTICES.find((key) => key === notice);
  useAnnounce(notice ? t(`call.failed.${noticeKey ?? 'SIP_FAILED'}`) : undefined);

  if (!snapshot)
    return <ActivityIndicator color={color.brand700} accessibilityLabel={t('app.loading')} />;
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

  return (
    <>
      <Header
        user={user}
        action={
          <Button
            variant="ghost"
            label={t('account.signOut')}
            disabled={busy}
            onPress={() => void signOut()}
          />
        }
      />
      {busy ? <Text style={styles.muted}>{t('account.signOutBusy')}</Text> : null}

      <Card tone={snapshot.call === 'RINGING' ? 'ringing' : undefined}>
        <Text style={styles.label}>{t('call.label')}</Text>
        <Text style={styles.callState} accessibilityLiveRegion="polite">
          {t(`call.${snapshot.call}`)}
        </Text>
        {snapshot.call === 'RINGING' ? (
          <View style={styles.actions}>
            <Button variant="primary" label={t('call.accept')} onPress={() => void run('accept')} />
            <Button label={t('call.decline')} onPress={() => void run('decline')} />
          </View>
        ) : null}
        {snapshot.call === 'ACTIVE' ? (
          <View style={styles.actions}>
            <Button
              label={t('call.mute')}
              toggled={snapshot.muted}
              onPress={() => void run('mute')}
            />
            <Button variant="danger" label={t('call.hangup')} onPress={() => void run('hangup')} />
          </View>
        ) : null}
        {snapshot.call === 'ACTIVE' && snapshot.muted ? (
          <Text style={styles.warning}>{t('call.mutedNote')}</Text>
        ) : null}
        {notice ? (
          <Text style={styles.error}>{t(`call.failed.${noticeKey ?? 'SIP_FAILED'}`)}</Text>
        ) : null}
      </Card>

      <Card>
        <StatusRow
          label={t('connection.label')}
          tone={connectionTone}
          text={
            snapshot.connection === 'STOPPED' && snapshot.stopReason
              ? t(`connection.stop.${snapshot.stopReason}`)
              : t(`connection.${snapshot.connection}`)
          }
        >
          {snapshot.connection === 'STOPPED' ? (
            snapshot.stopReason === 'AUTH' || snapshot.stopReason === 'SIGNED_OUT' ? (
              <Button label={t('connection.signInAgain')} onPress={() => void signOut()} />
            ) : snapshot.stopReason === 'REVOKED' ? (
              <Button label={t('connection.registerAgain')} onPress={retry} />
            ) : snapshot.stopReason === 'REPLACED' ? (
              <Button label={t('connection.retry')} onPress={retry} />
            ) : null
          ) : null}
        </StatusRow>
        <StatusRow
          label={t('attach.label')}
          tone={snapshot.attached ? 'ok' : 'warn'}
          text={
            snapshot.attached
              ? t('attach.attached')
              : t('attach.notAttached', { label: DEVICE_LABEL })
          }
        />
        <StatusRow label={t('sip.label')} tone={sipTone} text={t(`sip.${snapshot.sip}`)} />
        <StatusRow label={t('mic.label')} tone={micTone} text={t(`mic.${snapshot.microphone}`)}>
          {snapshot.microphone === 'DENIED' ? (
            <View style={styles.actions}>
              <Button
                label={t('mic.allow')}
                onPress={() =>
                  void microphoneState(true).then(() => client.current?.refreshMicrophone())
                }
              />
              <Button label={t('mic.openSettings')} onPress={() => void Linking.openSettings()} />
            </View>
          ) : null}
        </StatusRow>
      </Card>
      <Text style={styles.muted}>{t('app.keepOpen')}</Text>
    </>
  );
}

// --- root ---

function Root() {
  const [loaded, setLoaded] = useState(false);
  const [setup, setSetup] = useState<MobileSetup>();
  const [session, setSession] = useState<MobileSession>();
  const [user, setUser] = useState<SessionUser>();

  const open = useCallback(async (next: MobileSetup | undefined) => {
    setSetup(next);
    setUser(undefined);
    if (!next) {
      setSession(undefined);
      return;
    }
    const created = new MobileSession({
      issuer: next.oidcIssuer,
      clientId: next.oidcClientId,
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }),
      store: storage.tokens(next),
      onSession: (signedIn) => setUser(signedIn),
      onAccessToken: (token) => tokenListeners.forEach((listener) => listener(token)),
    });
    setSession(created);
    await created.restore();
  }, []);

  useEffect(() => {
    void storage.load(ALLOW_INSECURE_LOOPBACK).then(async () => {
      await open(storage.setup());
      setLoaded(true);
    });
  }, [open]);

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.screen} keyboardShouldPersistTaps="handled">
        {!loaded ? (
          <ActivityIndicator color={color.brand700} accessibilityLabel={i18n.t('app.loading')} />
        ) : !setup || !session ? (
          <>
            <Header />
            <Setup
              onSetup={(next) => {
                storage.saveSetup(next);
                void open(next);
              }}
            />
          </>
        ) : !user ? (
          <>
            <Header />
            <SignIn
              setup={setup}
              session={session}
              onChange={() => {
                // revoke and forget this server's session before another server can be set up
                void session.logout().finally(() => {
                  storage.saveSetup(undefined);
                  void open(undefined);
                });
              }}
            />
          </>
        ) : (
          <Phone key={user.username} setup={setup} session={session} user={user} />
        )}
        <LanguageSwitch />
      </ScrollView>
    </SafeAreaView>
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
  safe: { flex: 1, backgroundColor: color.surfacePage },
  screen: { padding: space[6], gap: space[6] },
  header: { flexDirection: 'row', alignItems: 'center', gap: space[5] },
  headerText: { flex: 1 },
  title: { fontSize: display, fontWeight: '700', color: color.textPrimary },
  subtitle: { fontSize: text.md, color: color.textSecondary },
  card: {
    gap: space[5],
    padding: space[6],
    borderWidth: 1,
    borderColor: color.borderSubtle,
    borderRadius: radius.xl,
    backgroundColor: color.surfaceRaised,
  },
  cardRinging: { borderColor: color.borderBrand, backgroundColor: color.surfaceSelected },
  cardTitle: { fontSize: text.lg, fontWeight: '600', color: color.textPrimary },
  body: { fontSize: text.md, lineHeight: 24, color: color.textPrimary },
  bodyStrong: { fontSize: text.md, lineHeight: 24, fontWeight: '600', color: color.textPrimary },
  label: { fontSize: text.base, fontWeight: '500', color: color.textSecondary },
  callState: { fontSize: display, fontWeight: '600', color: color.textPrimary },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: space[4] },
  muted: { fontSize: text.base, color: color.textSecondary, textAlign: 'center' },
  error: { fontSize: text.md, color: color.criticalFgStrong },
  warning: { fontSize: text.md, fontWeight: '500', color: color.attentionFgStrong },
  row: { gap: space[2] },
  rowLabel: { fontSize: text.base, color: color.textSecondary },
  rowValue: { flexDirection: 'row', alignItems: 'center', gap: space[3] },
  rowText: { flex: 1, fontSize: text.md, color: color.textPrimary },
  dot: { width: 10, height: 10, borderRadius: radius.pill },
  dot_ok: { backgroundColor: color.successSolid },
  dot_warn: { backgroundColor: color.attentionSolid },
  dot_bad: { backgroundColor: color.criticalSolid },
  dot_idle: { backgroundColor: color.neutralSolid },
  button: {
    minHeight: touch,
    minWidth: touch,
    paddingHorizontal: space[6],
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  button_primary: { backgroundColor: color.brand700, borderColor: color.brand700 },
  button_secondary: { backgroundColor: color.surfaceRaised, borderColor: color.borderDefault },
  button_danger: { backgroundColor: color.criticalSolid, borderColor: color.criticalSolid },
  button_ghost: { backgroundColor: 'transparent', borderColor: 'transparent' },
  button_pressed: { backgroundColor: color.surfaceSelected, borderColor: color.borderBrand },
  button_down: { opacity: 0.8 },
  button_disabled: { opacity: 0.5 },
  buttonText: { fontSize: text.md, fontWeight: '600' },
  buttonText_primary: { color: color.textOnBrand },
  buttonText_secondary: { color: color.textPrimary },
  buttonText_danger: { color: color.textOnBrand },
  buttonText_ghost: { color: color.textBrand },
  languages: { flexDirection: 'row', justifyContent: 'center', gap: space[4] },
  scannerCard: { gap: space[5] },
  // the camera keeps a usable size; the instructions sit below it, never on top
  scanner: { minHeight: 320, aspectRatio: 1, borderRadius: radius.xl, overflow: 'hidden' },
});
