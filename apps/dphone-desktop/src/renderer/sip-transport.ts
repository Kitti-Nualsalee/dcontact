/**
 * SIP over WebSocket with sip.js for D-Phone desktop (#1106). Follows the Workspace transport
 * (`apps/workspace/src/dphone/sip-js-transport.ts`): one registration per lease, one call at a time, the system
 * default microphone and speaker.
 */
import {
  Invitation,
  Registerer,
  RegistererState,
  SessionState,
  TransportState,
  UserAgent,
  type Web,
} from 'sip.js';
import type { SipCredentialLease } from '@d-contact/device-protocol/protocol';
import type { SipPort } from '@d-contact/device-protocol/client';

export interface SipEvents {
  ringing(): void;
  established(): void;
  ended(): void;
  lost(): void;
  audioBlocked(blocked: boolean): void;
}

const REGISTER_TIMEOUT_MS = 10_000;

export class SipJsTransport implements SipPort {
  private userAgent: UserAgent | undefined;
  private registerer: Registerer | undefined;
  private session: Invitation | undefined;

  constructor(
    private readonly remoteAudio: HTMLAudioElement,
    private readonly events: SipEvents,
  ) {}

  async configure(lease: SipCredentialLease): Promise<void> {
    await this.unregister();
    const uri = UserAgent.makeURI(`sip:${lease.extension}@${lease.sipDomain}`);
    if (!uri) throw new Error('SIP address is invalid');
    const userAgent = new UserAgent({
      uri,
      authorizationUsername: lease.authorizationUsername,
      authorizationPassword: lease.authorizationPassword,
      instanceId: lease.leaseId,
      instanceIdAlwaysAdded: true,
      transportOptions: { server: lease.wssUrl },
      logBuiltinEnabled: false,
      reconnectionAttempts: 0,
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: lease.iceServers },
      },
      delegate: { onInvite: (invitation) => this.receive(invitation) },
    });
    userAgent.transport.stateChange.addListener((state) => {
      if (state === TransportState.Disconnected && this.userAgent === userAgent) this.events.lost();
    });
    this.userAgent = userAgent;
    this.registerer = new Registerer(userAgent, {
      expires: 60,
      refreshFrequency: 80,
      instanceId: lease.leaseId,
      regId: 1,
    });
  }

  async register(): Promise<void> {
    const { userAgent, registerer } = this;
    if (!userAgent || !registerer) throw new Error('SIP transport is not configured');
    if (!userAgent.isConnected()) await userAgent.start();
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        registerer.stateChange.removeListener(onState);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(
        () => finish(new Error('SIP registration timed out')),
        REGISTER_TIMEOUT_MS,
      );
      const onState = (state: RegistererState) => {
        if (state === RegistererState.Registered) finish();
        else if (state === RegistererState.Terminated) finish(new Error('SIP registration ended'));
      };
      registerer.stateChange.addListener(onState);
      registerer
        .register({
          requestDelegate: {
            onReject: (response) =>
              finish(new Error(`SIP registration rejected: ${response.message.statusCode}`)),
          },
        })
        .catch((error: unknown) =>
          finish(error instanceof Error ? error : new Error('SIP registration failed')),
        );
    });
  }

  async unregister(): Promise<void> {
    const { userAgent, registerer } = this;
    this.userAgent = undefined;
    this.registerer = undefined;
    this.session = undefined;
    this.remoteAudio.srcObject = null;
    if (registerer) await registerer.unregister().catch(() => undefined);
    if (userAgent) await userAgent.stop().catch(() => undefined);
  }

  async accept(): Promise<void> {
    await this.required().accept({
      sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } },
    });
  }

  async reject(): Promise<void> {
    const session = this.required();
    await session.reject();
  }

  async hangup(): Promise<void> {
    const session = this.required();
    if (session.state === SessionState.Established) await session.bye();
    else await session.reject();
  }

  setMuted(muted: boolean): void {
    for (const sender of this.peerConnection()?.getSenders() ?? []) {
      if (sender.track?.kind === 'audio') sender.track.enabled = !muted;
    }
  }

  /** a click unblocks playback when the OS refused to autoplay */
  async playAudio(): Promise<void> {
    await this.remoteAudio.play();
    this.events.audioBlocked(false);
  }

  private receive(invitation: Invitation): void {
    if (this.session) {
      void invitation.reject({ statusCode: 486 });
      return;
    }
    this.session = invitation;
    invitation.stateChange.addListener((state) => {
      if (state === SessionState.Established) {
        this.attachRemoteAudio(invitation);
        this.events.established();
      }
      if (state === SessionState.Terminated) {
        if (this.session === invitation) {
          this.session = undefined;
          this.remoteAudio.srcObject = null;
        }
        this.events.ended();
      }
    });
    this.events.ringing();
  }

  private attachRemoteAudio(session: Invitation): void {
    const handler = session.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    const tracks = (handler?.peerConnection?.getReceivers() ?? []).flatMap((receiver) =>
      receiver.track ? [receiver.track] : [],
    );
    this.remoteAudio.srcObject = new MediaStream(tracks);
    this.remoteAudio
      .play()
      .then(() => this.events.audioBlocked(false))
      .catch(() => this.events.audioBlocked(true));
  }

  private peerConnection(): RTCPeerConnection | undefined {
    const handler = this.session?.sessionDescriptionHandler as
      Web.SessionDescriptionHandler | undefined;
    return handler?.peerConnection;
  }

  private required(): Invitation {
    if (!this.session) throw new Error('no SIP session');
    return this.session;
  }
}
