/**
 * SIP over WebSocket with sip.js for the D-Phone devices in Chromium: desktop (#1106) and the extension (#1186). Follows the Workspace transport
 * (`apps/workspace/src/dphone/sip-js-transport.ts`): one registration per lease, one call at a time, the microphone
 * and speaker chosen in the app (the system default until then).
 */
import {
  Invitation,
  Registerer,
  RegistererState,
  SessionState,
  TransportState,
  UserAgent,
  Web,
} from 'sip.js';
import type { SipCredentialLease } from '@d-contact/device-protocol/protocol';
import type { SipPort } from '@d-contact/device-protocol/client';
import {
  sipCaller,
  OUTBOUND_CALL_HEADER,
  type CallPeer,
} from '@d-contact/device-protocol/call-log';
import { watchMedia } from '@d-contact/device-protocol/media-watch';
import { openMicrophone, type AudioChoice } from './media.js';

export interface SipEvents {
  /** the caller as SIP shows it; not verified, for display only */
  ringing(peer: CallPeer, kind: { phone: boolean }): void;
  /** the ringing call is being turned down here (a button or a Workspace command) */
  declined(): void;
  established(): void;
  ended(): void;
  lost(): void;
  audioBlocked(blocked: boolean): void;
}

const REGISTER_TIMEOUT_MS = 10_000;
const RECONNECT_TIMEOUT_MS = 3_000;
/**
 * The caller waits this long at most for this computer's addresses. A TURN server in reach answers well within it; one
 * the network blocks never does, and sip.js would hold every answer for its default 5 s.
 */
const ICE_GATHERING_TIMEOUT_MS = 1_500;

export class SipJsTransport implements SipPort {
  private userAgent: UserAgent | undefined;
  private registerer: Registerer | undefined;
  private session: Invitation | undefined;

  constructor(
    private readonly remoteAudio: HTMLAudioElement,
    private readonly events: SipEvents,
    private audio: AudioChoice,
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
      sessionDescriptionHandlerFactory: Web.defaultSessionDescriptionHandlerFactory(() =>
        openMicrophone(this.audio.input),
      ),
      sessionDescriptionHandlerFactoryOptions: {
        iceGatheringTimeout: ICE_GATHERING_TIMEOUT_MS,
        peerConnectionConfiguration: { iceServers: lease.iceServers },
      },
      delegate: { onInvite: (invitation) => this.receive(invitation) },
    });
    userAgent.transport.stateChange.addListener((state) => {
      if (state === TransportState.Disconnected && this.userAgent === userAgent) this.events.lost();
    });
    this.userAgent = userAgent;
    const registerer = new Registerer(userAgent, {
      expires: 60,
      refreshFrequency: 80,
      instanceId: lease.leaseId,
      regId: 1,
    });
    // a refresh the server refuses (the API restarting, a Phone line that lapsed) unregisters without a transport
    // drop: report it as lost so the device asks for credentials again instead of showing a dead line as ready
    let registered = false;
    registerer.stateChange.addListener((state) => {
      if (state === RegistererState.Registered) registered = true;
      else if (
        registered &&
        (state === RegistererState.Unregistered || state === RegistererState.Terminated) &&
        this.registerer === registerer
      )
        this.events.lost();
    });
    this.registerer = registerer;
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
    this.events.declined();
    await session.reject();
  }

  async hangup(): Promise<void> {
    const session = this.required();
    if (session.state === SessionState.Established) {
      await this.reconnect();
      // it ended meanwhile (the far end, or the media watch): nothing left to hang up
      if (session.state !== SessionState.Established) return;
      // sip.js ends the call here even when the BYE cannot be sent
      await session.bye();
    } else {
      this.events.declined();
      await session.reject();
    }
  }

  /** one keypad tone in the audio stream (RFC 4733); Chromium sends it like any phone does */
  sendDtmf(tone: string): void {
    if (!/^[0-9*#]$/.test(tone)) throw new Error('not a DTMF tone');
    const dtmf = this.audioSender()?.dtmf;
    if (this.session?.state !== SessionState.Established || !dtmf?.canInsertDTMF)
      throw new Error('cannot send a tone now');
    // a new insert replaces what is still queued: keep it
    dtmf.insertDTMF(dtmf.toneBuffer + tone, 120, 70);
  }

  /** applies to a call in progress and to the next ones */
  async setAudio(choice: AudioChoice): Promise<void> {
    const inputChanged = choice.input !== this.audio.input;
    this.audio = choice;
    const sender = this.audioSender();
    if (!inputChanged || !sender?.track) return;
    const [track] = (await openMicrophone(choice.input)).getAudioTracks();
    if (!track) return;
    const current = sender.track;
    try {
      // the call ended, or another microphone was picked, while this one opened
      if (this.audioSender() !== sender || !current || this.audio.input !== choice.input)
        throw new Error('microphone no longer wanted');
      track.enabled = current.enabled;
      await sender.replaceTrack(track);
      // a mute while the track was replaced must hold
      track.enabled = current.enabled;
      current.stop();
    } catch (error) {
      track.stop();
      throw error;
    }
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
    let stopWatch: (() => void) | undefined;
    invitation.stateChange.addListener((state) => {
      if (state === SessionState.Established) {
        this.attachRemoteAudio(invitation);
        const connection = this.peerConnection();
        if (connection) {
          stopWatch = watchMedia(connection, () => {
            if (this.session === invitation) void this.hangup().catch(() => undefined);
          });
        }
        this.events.established();
      }
      if (state === SessionState.Terminated) {
        stopWatch?.();
        if (this.session === invitation) {
          this.session = undefined;
          this.remoteAudio.srcObject = null;
        }
        this.events.ended();
      }
    });
    const identity = invitation.remoteIdentity;
    const { peer, phone } = sipCaller(
      identity.uri.user,
      identity.displayName,
      invitation.request.getHeader(OUTBOUND_CALL_HEADER),
    );
    // without a number the name is the server's own label ("Callback"): the app says the number is withheld
    this.events.ringing(peer.number ? peer : { number: '' }, { phone });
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

  private audioSender(): RTCRtpSender | undefined {
    return this.peerConnection()
      ?.getSenders()
      .find((sender) => sender.track?.kind === 'audio');
  }

  /** signalling may have dropped during the call: try to bring it back so the far end gets the BYE */
  private async reconnect(): Promise<void> {
    const { userAgent } = this;
    if (!userAgent || userAgent.isConnected()) return;
    await Promise.race([
      userAgent.reconnect().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, RECONNECT_TIMEOUT_MS)),
    ]);
  }

  private required(): Invitation {
    if (!this.session) throw new Error('no SIP session');
    return this.session;
  }
}
