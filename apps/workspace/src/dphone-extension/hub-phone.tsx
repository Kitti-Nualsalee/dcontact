/** The extension as a device of the Device Hub (#1186, ADR-039): signs in by itself and is selected in Workspace */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@d-contact/ui-react';
import type { CallPeer } from '@d-contact/device-protocol/call-log';
import { DeviceClient, type DeviceSnapshot } from '@d-contact/device-protocol/client';
import {
  DEVICE_SOCKET_PATH,
  type DeviceMicrophoneState,
} from '@d-contact/device-protocol/protocol';
import { probeMicrophone, Ringtone } from '@d-contact/dphone-web/media';
import { readiness, readinessTone } from '@d-contact/dphone-web/readiness';
import { SipJsTransport } from '@d-contact/dphone-web/sip-transport';
import { catalog, readLanguage, type Language } from './catalog.js';
import { browser } from './chrome.js';
import { hubUrl, type HubConfig } from './hub-config.js';
import { PhoneFrame, PhoneIcon } from './phone-frame.js';
import { ExtensionSession, SignInCancelledError, type SessionUser } from './session.js';

/** who is on the line; not verified, for display only */
interface Caller {
  peer: CallPeer;
  /** to the user's own Phone number: Workspace cannot answer it */
  phone: boolean;
}

const APP_VERSION = '0.1.0';

/** Chrome asks the user only after a click on the button that says what it is for */
async function microphoneIfAllowed(): Promise<DeviceMicrophoneState> {
  const { state } = await navigator.permissions.query({ name: 'microphone' as PermissionName });
  if (state === 'prompt') return 'UNKNOWN';
  return probeMicrophone();
}

/** Chrome tells these apart only by its words */
async function openSignIn(url: string, interactive: boolean): Promise<string | undefined> {
  try {
    return await browser.identity.launchWebAuthFlow({ url, interactive });
  } catch (error) {
    const words = error instanceof Error ? error.message : '';
    if (/did not approve|interaction required/i.test(words)) return undefined;
    throw error;
  }
}

type Running = {
  client: DeviceClient;
  sip: SipJsTransport;
  ringtone: Ringtone;
  audio: HTMLAudioElement;
};

type CallAction = 'answer' | 'decline' | 'hangUp' | 'toggleMute';

class HubPhoneRuntime {
  private running: Running | undefined;
  private user: SessionUser | undefined;
  readonly session: ExtensionSession;

  constructor(
    private readonly config: HubConfig,
    private readonly listener: {
      user(user: SessionUser | undefined, expired: boolean): void;
      snapshot(snapshot: DeviceSnapshot | undefined): void;
      caller(caller: Caller): void;
      audioBlocked(blocked: boolean): void;
    },
  ) {
    this.session = new ExtensionSession({
      issuer: config.issuer,
      clientId: config.clientId,
      redirectUri: browser.identity.getRedirectURL(),
      flow: openSignIn,
      storage: browser.storage.session,
      preferences: browser.storage.local,
      busy: () => this.inCall(),
      onUser: (user, expired) => this.signedIn(user, expired === true),
      onAccessToken: (token) => this.running?.client.tokenRefreshed(token),
    });
  }

  inCall(): boolean {
    return (this.running?.client.snapshot().call ?? 'IDLE') !== 'IDLE';
  }

  private signedIn(user: SessionUser | undefined, expired: boolean): void {
    if (user?.id === this.user?.id && (this.running !== undefined) === (user !== undefined)) return;
    this.stop();
    this.user = user;
    this.listener.user(user, expired);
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
        ringing: (peer, { phone }) => {
          this.listener.caller({ peer, phone });
          client.sipRinging();
        },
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

  async signIn(): Promise<void> {
    await this.session.signIn();
    // a phone the Hub had stopped is still there for the same user
    const { running } = this;
    if (running?.client.snapshot().connection === 'STOPPED') running.client.start();
  }

  async signOut(): Promise<void> {
    this.stop();
    await this.session.signOut();
  }

  call(action: CallAction): Promise<{ ok: boolean; reason?: string }> {
    return this.running?.client[action]() ?? Promise.resolve({ ok: false, reason: 'NO_CALL' });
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

type SignIn = 'restoring' | 'needed' | 'expired' | 'pending' | 'leaving' | 'done';

/** brings the phone tab that owns the line to the front */
async function showOwner(): Promise<void> {
  const [tabs, mine] = await Promise.all([
    browser.runtime.getContexts({
      contextTypes: ['TAB'],
      documentUrls: [browser.runtime.getURL('extension.html')],
    }),
    browser.tabs.getCurrent(),
  ]);
  const owner = tabs.find(({ tabId }) => tabId !== mine?.id);
  if (!owner) return;
  await browser.tabs.update(owner.tabId, { active: true });
  await browser.windows.update(owner.windowId, { focused: true });
}

function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p className="dp-error" role="alert">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
        <circle cx="8" cy="8" r="6.5" />
        <path d="M8 4.5v4M8 11v.5" strokeLinecap="round" />
      </svg>
      <span>{children}</span>
    </p>
  );
}

export function HubPhone({ config }: { config: HubConfig }) {
  const [language, setLanguage] = useState<Language>(readLanguage);
  const text = catalog[language];
  const hub = text.hub;
  const [duplicate, setDuplicate] = useState(false);
  const [signIn, setSignIn] = useState<SignIn>('restoring');
  const [signInFailed, setSignInFailed] = useState(false);
  const [user, setUser] = useState<SessionUser>();
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>();
  const [caller, setCaller] = useState<Caller>();
  const [lineFailed, setLineFailed] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [microphonePending, setMicrophonePending] = useState(false);
  const [callFailure, setCallFailure] = useState<string>();
  const runtime = useRef<HubPhoneRuntime>(undefined);
  const commanding = useRef(false);
  const heading = useRef<HTMLParagraphElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  /** a button that goes away takes the focus with it; set when the user pressed one */
  const pressed = useRef(false);

  useEffect(() => {
    let release: (() => void) | undefined;
    const closed = new AbortController();
    const refresh = () => runtime.current?.refreshMicrophone();
    // closing the tab ends the call
    const leaving = (event: BeforeUnloadEvent) => {
      if (runtime.current?.inCall()) event.preventDefault();
    };
    window.addEventListener('beforeunload', leaving);
    navigator.mediaDevices.addEventListener('devicechange', refresh);
    const own = async () => {
      if (closed.signal.aborted) return;
      setDuplicate(false);
      const phone = new HubPhoneRuntime(config, {
        user: (next, expired) => {
          setUser(next);
          setSignInFailed(false);
          setSignIn(next ? 'done' : expired ? 'expired' : 'needed');
        },
        snapshot: (next) => {
          setSnapshot(next);
          // between two tries the line is not "connecting": it keeps failing until it is registered
          if (!next || next.connection === 'STOPPED' || next.sip === 'REGISTERED')
            setLineFailed(false);
          else if (next.sip === 'FAILED') setLineFailed(true);
          if (!next || next.call === 'IDLE') setAudioBlocked(false);
        },
        caller: (next) => {
          setCaller(next);
          setCallFailure(undefined);
        },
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
    };
    // one phone tab owns the line; a second one would take it from the first, so it waits for its turn
    let owned = false;
    void navigator.locks
      .request('d-phone-owner', { ifAvailable: true }, async (lock) => {
        owned = lock !== null;
        if (owned) await own();
      })
      .then(async () => {
        if (owned || closed.signal.aborted) return;
        setDuplicate(true);
        await navigator.locks.request('d-phone-owner', { signal: closed.signal }, own);
      })
      .catch(() => undefined);
    return () => {
      closed.abort();
      window.removeEventListener('beforeunload', leaving);
      navigator.mediaDevices.removeEventListener('devicechange', refresh);
      release?.();
    };
  }, [config]);

  const call = snapshot?.call ?? 'IDLE';
  const ready = snapshot
    ? readiness(lineFailed ? { ...snapshot, sip: 'FAILED' } : snapshot, { agent: user?.agent })
    : undefined;
  const stopReason = ready === 'STOPPED' ? (snapshot?.stopReason ?? 'REPLACED') : undefined;
  const state: keyof typeof hub.state =
    signIn === 'pending'
      ? 'SIGNING_IN'
      : signIn === 'leaving'
        ? 'LEAVING'
        : signIn === 'expired'
          ? 'EXPIRED'
          : signIn === 'needed'
            ? 'SIGN_IN'
            : !snapshot || !ready
              ? 'RESTORING'
              : call === 'RINGING' && caller?.phone
                ? 'RINGING_PHONE'
                : call !== 'IDLE' && caller?.peer.outgoing
                  ? `${call}_OUTGOING`
                  : call !== 'IDLE'
                    ? call
                    : ready === 'STOPPED'
                      ? stopReason!
                      : ready === 'PHONE_LINE' && user?.agent === false
                        ? 'PHONE_LINE_ONLY'
                        : ready;
  const card = duplicate ? text.status.duplicate : hub.state[state];
  const tone = duplicate
    ? 'warn'
    : signIn === 'expired'
      ? 'bad'
      : signIn !== 'done' || !ready
        ? undefined
        : call !== 'IDLE'
          ? call === 'RINGING'
            ? 'ringing'
            : 'active'
          : readinessTone(ready);

  // where the keyboard goes: the caller when it rings (not Answer: a Space meant for something else must not take the
  // call), mute during the call, and the status when the pressed button went away
  const shown = duplicate ? 'duplicate' : state;
  useEffect(() => {
    if (call === 'RINGING') heading.current?.focus();
    else if (call === 'ACTIVE') actions.current?.querySelector('button')?.focus();
    else if (pressed.current && document.activeElement === document.body) {
      pressed.current = false;
      heading.current?.focus();
    }
  }, [call, shown, snapshot?.microphone]);

  const press = (action: () => void) => () => {
    pressed.current = true;
    action();
  };
  const enter = press(() => {
    if (signIn === 'pending') return;
    const before = signIn;
    setSignIn('pending');
    setSignInFailed(false);
    void runtime.current?.signIn().then(
      () => setSignIn('done'),
      (error: unknown) => {
        setSignIn(before);
        setSignInFailed(!(error instanceof SignInCancelledError));
      },
    );
  });
  const leave = press(() => {
    setSignIn('leaving');
    void runtime.current?.signOut();
  });
  const allowMicrophone = press(() => {
    if (microphonePending) return;
    setMicrophonePending(true);
    void runtime.current
      ?.allowMicrophone()
      .catch(() => undefined)
      .finally(() => setMicrophonePending(false));
  });
  const command = (action: CallAction) =>
    press(() => {
      // a second press while the first one is applied would be refused and look like a failure
      if (commanding.current) return;
      commanding.current = true;
      setCallFailure(undefined);
      void runtime.current
        ?.call(action)
        .then((result) => {
          if (!result.ok) setCallFailure(result.reason ?? 'SIP_FAILED');
        })
        .finally(() => {
          commanding.current = false;
        });
    });

  const failures: Record<string, string> = hub.failed;
  const idle = !duplicate && call === 'IDLE';
  let main: ReactNode = null;
  if (idle && (signIn === 'needed' || signIn === 'pending'))
    main = (
      <Button variant="primary" onPress={enter}>
        {hub.signIn}
      </Button>
    );
  else if (idle && (signIn === 'expired' || stopReason === 'AUTH' || stopReason === 'SIGNED_OUT'))
    main = (
      <Button variant="primary" onPress={enter}>
        {hub.signInAgain}
      </Button>
    );
  else if (
    idle &&
    (stopReason === 'REVOKED' || stopReason === 'REPLACED' || stopReason === 'DEVICE_LIMIT')
  )
    main = (
      <Button variant="primary" onPress={press(() => runtime.current?.retry())}>
        {stopReason === 'REVOKED' ? hub.registerAgain : hub.retry}
      </Button>
    );

  return (
    <PhoneFrame language={language} onLanguage={setLanguage} subtitle={hub.subtitle}>
      <div className="dp-layout">
        <section
          className="dp-card dp-call"
          aria-labelledby="connection-title"
          data-status={duplicate ? 'duplicate' : tone}
        >
          <span className="dp-glyph">
            <PhoneIcon />
          </span>
          <div>
            <h2 id="connection-title" className="dp-section-label">
              {text.connection}
            </h2>
            <div role="status">
              <p className="dp-state" ref={heading} tabIndex={-1}>
                <span className="dp-dot" aria-hidden="true" />
                {card.label}
              </p>
              {call !== 'IDLE' && (
                <p className="dp-caller">
                  {caller?.peer.name || caller?.peer.number || hub.withheld}
                </p>
              )}
              {call !== 'IDLE' && caller?.peer.name && caller.peer.number && (
                <p className="dp-detail">{caller.peer.number}</p>
              )}
              <p className="dp-detail">{card.detail}</p>
            </div>
            {call === 'ACTIVE' && snapshot?.muted && (
              <p className="dp-detail" role="status">
                <strong>{hub.muted}</strong>
              </p>
            )}
            {user && call === 'IDLE' && (
              <p className="dp-detail">{hub.signedInAs.replace('{name}', () => user.name)}</p>
            )}
          </div>
          {signInFailed && <ErrorText>{hub.signInFailed}</ErrorText>}
          {callFailure && call !== 'IDLE' && (
            <ErrorText>{failures[callFailure] ?? hub.failed.SIP_FAILED}</ErrorText>
          )}
          {audioBlocked && call === 'ACTIVE' && <ErrorText>{hub.audioBlocked}</ErrorText>}
          <div className="dp-actions" ref={actions}>
            {call === 'RINGING' && (
              <>
                <Button variant="primary" onPress={command('answer')}>
                  {hub.accept}
                </Button>
                <Button variant="secondary" onPress={command('decline')}>
                  {hub.decline}
                </Button>
              </>
            )}
            {call === 'ACTIVE' && (
              <>
                <Button variant="secondary" onPress={command('toggleMute')}>
                  {snapshot?.muted ? hub.unmute : hub.mute}
                </Button>
                <Button variant="danger" onPress={command('hangUp')}>
                  {hub.hangup}
                </Button>
                {audioBlocked && (
                  <Button variant="secondary" onPress={() => runtime.current?.playAudio()}>
                    {hub.enableAudio}
                  </Button>
                )}
              </>
            )}
            {main}
            {idle && user && signIn === 'done' && (
              <Button variant="secondary" size="sm" onPress={leave}>
                {hub.signOut}
              </Button>
            )}
            {duplicate && (
              <Button variant="primary" onPress={() => void showOwner().catch(() => undefined)}>
                {hub.goToTab}
              </Button>
            )}
          </div>
        </section>
        {!duplicate && (
          <div className="dp-setup">
            {user && snapshot && (
              <section className="dp-card dp-audio" aria-labelledby="audio-title">
                <h2 id="audio-title">{text.audio}</h2>
                <p className="dp-detail" role="status">
                  {microphonePending
                    ? text.micPending
                    : {
                        READY: text.micReady,
                        UNKNOWN: text.micNeeded,
                        DENIED: hub.micDenied,
                        MISSING: hub.micMissing,
                      }[snapshot.microphone]}
                </p>
                {snapshot.microphone !== 'READY' && (
                  <Button variant="primary" onPress={allowMicrophone}>
                    {snapshot.microphone === 'UNKNOWN' ? text.enableMic : hub.micCheck}
                  </Button>
                )}
              </section>
            )}
            <section className="dp-card" aria-labelledby="setup-title">
              <h2 id="setup-title">{text.instructions}</h2>
              <ol className="dp-steps">
                <li>{hub.firstStep}</li>
                {user?.agent !== false && <li>{hub.secondStep}</li>}
                <li>{user?.agent === false ? hub.thirdStepPhone : hub.thirdStep}</li>
              </ol>
            </section>
          </div>
        )}
      </div>
    </PhoneFrame>
  );
}
