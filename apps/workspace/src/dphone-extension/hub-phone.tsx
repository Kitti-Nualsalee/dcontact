/** The extension as a device of the Device Hub (#1186, ADR-039): signs in by itself and is selected in Workspace */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@d-contact/ui-react';
import { DeviceClient, type DeviceSnapshot } from '@d-contact/device-protocol/client';
import {
  DEVICE_SOCKET_PATH,
  type DeviceMicrophoneState,
} from '@d-contact/device-protocol/protocol';
import { probeMicrophone, Ringtone } from '@d-contact/dphone-web/media';
import { readiness, readinessTone } from '@d-contact/dphone-web/readiness';
import { SipJsTransport } from '@d-contact/dphone-web/sip-transport';
import { catalog, type Language } from './catalog.js';
import { browser } from './chrome.js';
import { hubUrl, type HubConfig } from './hub-config.js';
import { PhoneFrame, PhoneIcon } from './phone-frame.js';
import { ExtensionSession, type SessionUser } from './session.js';

const APP_VERSION = '0.1.0';

/** Chrome asks the user only after a click on the button that says what it is for */
async function microphoneIfAllowed(): Promise<DeviceMicrophoneState> {
  const { state } = await navigator.permissions.query({ name: 'microphone' as PermissionName });
  if (state === 'prompt') return 'UNKNOWN';
  return probeMicrophone();
}

type Running = {
  client: DeviceClient;
  sip: SipJsTransport;
  ringtone: Ringtone;
  audio: HTMLAudioElement;
};

class HubPhoneRuntime {
  private running: Running | undefined;
  private user: SessionUser | undefined;
  readonly session: ExtensionSession;

  constructor(
    private readonly config: HubConfig,
    private readonly listener: {
      user(user: SessionUser | undefined): void;
      snapshot(snapshot: DeviceSnapshot | undefined): void;
      audioBlocked(blocked: boolean): void;
    },
  ) {
    this.session = new ExtensionSession({
      issuer: config.issuer,
      clientId: config.clientId,
      redirectUri: browser.identity.getRedirectURL(),
      // without the user it rejects when Keycloak shows a page instead of going straight back
      flow: (url, interactive) =>
        browser.identity.launchWebAuthFlow({ url, interactive }).catch(() => undefined),
      storage: browser.storage.session,
      busy: () => this.inCall(),
      onUser: (user) => this.signedIn(user),
      onAccessToken: (token) => this.running?.client.tokenRefreshed(token),
    });
  }

  inCall(): boolean {
    return (this.running?.client.snapshot().call ?? 'IDLE') !== 'IDLE';
  }

  private signedIn(user: SessionUser | undefined): void {
    if (user?.id === this.user?.id && (this.running !== undefined) === (user !== undefined)) return;
    this.stop();
    this.user = user;
    this.listener.user(user);
    if (user) this.start(user);
  }

  private start(user: SessionUser): void {
    const audio = new Audio();
    audio.autoplay = true;
    const ringtone = new Ringtone('');
    // the Hub knows this phone by an id per user and server; it is not a secret
    const idKey = `dphone.device:${this.config.apiUrl}:${user.id}`;
    const sip: SipJsTransport = new SipJsTransport(
      audio,
      {
        ringing: () => client.sipRinging(),
        declined: () => undefined,
        established: () => client.sipEstablished(),
        ended: () => client.sipEnded(),
        lost: () => client.sipLost(),
        audioBlocked: this.listener.audioBlocked,
      },
      { input: '', output: '' },
    );
    const client: DeviceClient = new DeviceClient({
      kind: 'chrome-extension',
      hubUrl: hubUrl(this.config.apiUrl, DEVICE_SOCKET_PATH),
      accessToken: (request) => this.session.accessToken(request),
      deviceId: localStorage.getItem(idKey) ?? undefined,
      onDeviceId: (id) =>
        id === null ? localStorage.removeItem(idKey) : localStorage.setItem(idKey, id),
      label: 'Chrome',
      appVersion: APP_VERSION,
      sip,
      microphone: microphoneIfAllowed,
      openSocket: (url) => new WebSocket(url) as never,
      onChange: (snapshot) => {
        if (this.running?.client !== client) return;
        if (snapshot.call === 'RINGING') ringtone.start();
        else ringtone.stop();
        this.listener.snapshot(snapshot);
      },
    });
    this.running = { client, sip, ringtone, audio };
    this.listener.snapshot(client.snapshot());
    client.start();
  }

  stop(): void {
    const { running } = this;
    this.running = undefined;
    this.listener.snapshot(undefined);
    if (!running) return;
    running.ringtone.stop();
    void running.client.stop();
    running.audio.srcObject = null;
  }

  retry(): void {
    const { user } = this;
    const reason = this.running?.client.snapshot().stopReason;
    if (reason === 'REVOKED' && user) {
      // a revoked id is refused forever: come back as a new device
      localStorage.removeItem(`dphone.device:${this.config.apiUrl}:${user.id}`);
      this.stop();
      this.start(user);
    } else this.running?.client.start();
  }

  async signOut(): Promise<void> {
    this.stop();
    await this.session.signOut();
  }

  call(action: 'answer' | 'decline' | 'hangUp') {
    return this.running?.client[action]() ?? Promise.resolve({ ok: false });
  }

  async allowMicrophone(): Promise<void> {
    await probeMicrophone();
    await this.running?.client.refreshMicrophone();
  }

  refreshMicrophone(): void {
    void this.running?.client.refreshMicrophone();
  }

  playAudio(): void {
    void this.running?.sip.playAudio().catch(() => undefined);
  }
}

type SignIn = 'restoring' | 'needed' | 'pending' | 'failed' | 'done';

export function HubPhone({ config }: { config: HubConfig }) {
  const [language, setLanguage] = useState<Language>('th');
  const text = catalog[language];
  const hub = text.hub;
  const [duplicate, setDuplicate] = useState(false);
  const [signIn, setSignIn] = useState<SignIn>('restoring');
  const [user, setUser] = useState<SessionUser>();
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>();
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [microphonePending, setMicrophonePending] = useState(false);
  const [callFailed, setCallFailed] = useState(false);
  const runtime = useRef<HubPhoneRuntime>(undefined);

  useEffect(() => {
    let release: (() => void) | undefined;
    let closed = false;
    const refresh = () => runtime.current?.refreshMicrophone();
    // closing the tab ends the call
    const leaving = (event: BeforeUnloadEvent) => {
      if (runtime.current?.inCall()) event.preventDefault();
    };
    window.addEventListener('beforeunload', leaving);
    navigator.mediaDevices.addEventListener('devicechange', refresh);
    // one phone tab owns the line; a second one would take it from the first
    void navigator.locks.request('d-phone-owner', { ifAvailable: true }, async (lock) => {
      if (closed) return;
      if (!lock) {
        setDuplicate(true);
        return;
      }
      const phone = new HubPhoneRuntime(config, {
        user: (next) => {
          setUser(next);
          setSignIn(next ? 'done' : 'needed');
        },
        snapshot: setSnapshot,
        audioBlocked: setAudioBlocked,
      });
      runtime.current = phone;
      const ended = new Promise<void>((resolve) => {
        release = resolve;
      });
      const restored = await phone.session.restore().catch(() => undefined);
      if (!restored) setSignIn((current) => (current === 'restoring' ? 'needed' : current));
      await ended;
      phone.stop();
    });
    return () => {
      closed = true;
      window.removeEventListener('beforeunload', leaving);
      navigator.mediaDevices.removeEventListener('devicechange', refresh);
      release?.();
    };
  }, [config]);

  const onSignIn = async () => {
    setSignIn('pending');
    try {
      await runtime.current?.session.signIn();
    } catch {
      setSignIn('failed');
    }
  };
  const allowMicrophone = async () => {
    setMicrophonePending(true);
    await runtime.current?.allowMicrophone().catch(() => undefined);
    setMicrophonePending(false);
  };
  const call = async (action: 'answer' | 'decline' | 'hangUp') => {
    setCallFailed(false);
    const result = await runtime.current?.call(action);
    if (!result?.ok) setCallFailed(true);
  };

  const ready = snapshot ? readiness(snapshot) : undefined;
  const state = !snapshot
    ? 'RESTORING'
    : snapshot.call !== 'IDLE'
      ? snapshot.call
      : ready === 'STOPPED'
        ? (snapshot.stopReason ?? 'CONNECTING')
        : ready!;
  const card = duplicate
    ? text.status.duplicate
    : user || signIn === 'restoring'
      ? hub.state[state]
      : { label: hub.signInTitle, detail: hub.signInDetail };
  const tone = !snapshot || snapshot.call !== 'IDLE' || !ready ? undefined : readinessTone(ready);

  return (
    <PhoneFrame language={language} onLanguage={setLanguage} subtitle={hub.subtitle}>
      <div className="dp-layout">
        <section
          className="dp-card dp-call"
          aria-labelledby="connection-title"
          data-status={
            duplicate
              ? 'duplicate'
              : snapshot?.call === 'RINGING'
                ? 'ringing'
                : snapshot?.call === 'ACTIVE'
                  ? 'active'
                  : tone
          }
        >
          <span className="dp-glyph">
            <PhoneIcon />
          </span>
          <div role="status">
            <h2 id="connection-title" className="dp-section-label">
              {text.connection}
            </h2>
            <p className="dp-state">
              <span className="dp-dot" aria-hidden="true" />
              {card.label}
            </p>
            <p className="dp-detail">{card.detail}</p>
            {user && (
              <p className="dp-detail">{hub.signedInAs.replace('{name}', () => user.name)}</p>
            )}
          </div>
          {signIn === 'failed' && (
            <p className="dp-detail" role="alert">
              {hub.signInFailed}
            </p>
          )}
          {callFailed && snapshot?.call !== 'IDLE' && (
            <p className="dp-detail" role="alert">
              {hub.callFailed}
            </p>
          )}
          <div className="dp-actions">
            {!duplicate && !user && signIn !== 'restoring' && (
              <Button
                variant="primary"
                isDisabled={signIn === 'pending'}
                onPress={() => void onSignIn()}
              >
                {signIn === 'pending' ? hub.signingIn : hub.signIn}
              </Button>
            )}
            {snapshot?.call === 'RINGING' && (
              <>
                <Button variant="primary" onPress={() => void call('answer')}>
                  {hub.accept}
                </Button>
                <Button variant="secondary" onPress={() => void call('decline')}>
                  {hub.decline}
                </Button>
              </>
            )}
            {snapshot?.call === 'ACTIVE' && (
              <Button variant="danger" onPress={() => void call('hangUp')}>
                {hub.hangup}
              </Button>
            )}
            {ready === 'STOPPED' && (
              <Button variant="primary" onPress={() => runtime.current?.retry()}>
                {hub.retry}
              </Button>
            )}
            {user && snapshot?.call === 'IDLE' && (
              <Button variant="ghost" onPress={() => void runtime.current?.signOut()}>
                {hub.signOut}
              </Button>
            )}
          </div>
        </section>
        <div className="dp-setup">
          {user && snapshot && (
            <section className="dp-card dp-audio" aria-labelledby="audio-title">
              <h2 id="audio-title">{text.audio}</h2>
              <p className="dp-detail" role="status">
                {microphonePending
                  ? text.micPending
                  : snapshot.microphone === 'READY'
                    ? text.micReady
                    : snapshot.microphone === 'UNKNOWN'
                      ? text.micNeeded
                      : text.micFailed}
              </p>
              {snapshot.microphone !== 'READY' && (
                <Button
                  variant="primary"
                  isDisabled={microphonePending}
                  onPress={() => void allowMicrophone()}
                >
                  {snapshot.microphone === 'UNKNOWN' ? text.enableMic : text.retryMic}
                </Button>
              )}
              {audioBlocked && (
                <>
                  <p className="dp-detail" role="alert">
                    {text.audioBlocked}
                  </p>
                  <Button variant="primary" onPress={() => runtime.current?.playAudio()}>
                    {text.enableAudio}
                  </Button>
                </>
              )}
            </section>
          )}
          <section className="dp-card" aria-labelledby="setup-title">
            <h2 id="setup-title">{text.instructions}</h2>
            <ol className="dp-steps">
              <li>{hub.firstStep}</li>
              <li>{hub.secondStep}</li>
              <li>{hub.thirdStep}</li>
            </ol>
          </section>
        </div>
      </div>
    </PhoneFrame>
  );
}
