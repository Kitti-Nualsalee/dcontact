/**
 * SIP over WebSocket for D-Phone mobile (#1108): sip.js on top of react-native-webrtc (its globals are registered
 * in index.ts before sip.js loads). Same rules as the desktop transport: one registration per lease, one call at a
 * time. react-native-webrtc plays the remote audio by itself, so there is no audio element.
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
import type { SipPort } from '../../../packages/device-protocol/src/client';
import { watchMedia } from '../../../packages/device-protocol/src/media-watch';
import { candidatesReady } from './ice-candidates';
import { RELAY_WAIT_MS, RelayProbe, type ProbeConnection } from './relay-probe';
import {
  sipCaller,
  OUTBOUND_CALL_HEADER,
  type CallPeer,
} from '../../../packages/device-protocol/src/call-log';
import type { SipCredentialLease } from '../../../packages/device-protocol/src/protocol';

export interface SipEvents {
  /** the caller as SIP shows it (display name and user part); not verified, for display only */
  ringing(peer: CallPeer, kind: { phone: boolean }): void;
  established(): void;
  ended(): void;
  lost(): void;
  /** the ringing call is being turned down by this phone (its own button or a Workspace command) */
  declined(): void;
}

const REGISTER_TIMEOUT_MS = 10_000;
const RECONNECT_TIMEOUT_MS = 3_000;
/** how much longer an answer waits for its first address */
const ICE_FIRST_CANDIDATE_MS = 3_000;

/**
 * sip.js's handler, except that it does not answer before there is an address for audio (`ice-candidates.ts`) and
 * does not wait in full for a relay the network blocks (`relay-probe.ts`)
 */
class MobileSessionDescriptionHandler extends Web.SessionDescriptionHandler {
  iceWaitMs: () => number = () => RELAY_WAIT_MS;

  protected override async waitForIceGatheringComplete(restart?: boolean): Promise<void> {
    await super.waitForIceGatheringComplete(restart, this.iceWaitMs());
    await candidatesReady({
      sdp: () => this._peerConnection?.localDescription?.sdp,
      gathering: () => this._peerConnection?.iceGatheringState === 'gathering',
      timeoutMs: ICE_FIRST_CANDIDATE_MS,
    });
  }
}

export class MobileSipTransport implements SipPort {
  private userAgent: UserAgent | undefined;
  private registerer: Registerer | undefined;
  private session: Invitation | undefined;
  private iceServers: SipCredentialLease['iceServers'] = [];
  private relayProbe: RelayProbe | undefined;

  constructor(private readonly events: SipEvents) {}

  async configure(lease: SipCredentialLease): Promise<void> {
    await this.unregister();
    const uri = UserAgent.makeURI(`sip:${lease.extension}@${lease.sipDomain}`);
    if (!uri) throw new Error('SIP address is invalid');
    this.iceServers = lease.iceServers;
    const userAgent = new UserAgent({
      uri,
      authorizationUsername: lease.authorizationUsername,
      authorizationPassword: lease.authorizationPassword,
      instanceId: lease.leaseId,
      instanceIdAlwaysAdded: true,
      transportOptions: { server: lease.wssUrl },
      logBuiltinEnabled: false,
      reconnectionAttempts: 0,
      sessionDescriptionHandlerFactory: (session) => {
        const handler = new MobileSessionDescriptionHandler(
          session.userAgent.getLogger('sip.SessionDescriptionHandler'),
          Web.defaultMediaStreamFactory(),
          {
            iceGatheringTimeout: RELAY_WAIT_MS,
            peerConnectionConfiguration: {
              ...Web.defaultPeerConnectionConfiguration(),
              iceServers: lease.iceServers,
            },
          },
        );
        handler.iceWaitMs = () => this.relayProbe?.waitMs() ?? RELAY_WAIT_MS;
        return handler;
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
    this.relayProbe?.stop();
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

  /**
   * one keypad tone during a call, as SIP INFO (application/dtmf-relay): react-native-webrtc has no RTP DTMF sender.
   * The device declares `dtmf-info`, so the API has FreeSWITCH create the leg to it with `dtmf_type=info` (#1113)
   */
  async sendDtmf(tone: string): Promise<void> {
    if (!/^[0-9*#]$/.test(tone)) throw new Error('not a DTMF tone');
    const session = this.required();
    if (session.state !== SessionState.Established) throw new Error('no call in progress');
    await session.info({
      requestOptions: {
        body: {
          contentDisposition: 'render',
          contentType: 'application/dtmf-relay',
          content: `Signal=${tone}\r\nDuration=160`,
        },
      },
    });
  }

  setMuted(muted: boolean): void {
    const handler = this.session?.sessionDescriptionHandler as
      Web.SessionDescriptionHandler | undefined;
    for (const sender of handler?.peerConnection?.getSenders() ?? []) {
      if (sender.track?.kind === 'audio') sender.track.enabled = !muted;
    }
  }

  private receive(invitation: Invitation): void {
    if (this.session) {
      void invitation.reject({ statusCode: 486 });
      return;
    }
    this.session = invitation;
    this.relayProbe?.stop();
    this.relayProbe = this.iceServers.length
      ? new RelayProbe(
          this.iceServers,
          (config) => new RTCPeerConnection(config) as unknown as ProbeConnection,
        )
      : undefined;
    let stopWatch: (() => void) | undefined;
    const probe = this.relayProbe;
    invitation.stateChange.addListener((state) => {
      if (state === SessionState.Established || state === SessionState.Terminated) probe?.stop();
      if (state === SessionState.Established) {
        const { peerConnection } =
          (invitation.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined) ?? {};
        if (peerConnection) {
          stopWatch = watchMedia(peerConnection, () => {
            if (this.session === invitation) void this.hangup().catch(() => undefined);
          });
        }
        this.events.established();
      }
      if (state === SessionState.Terminated) {
        stopWatch?.();
        if (this.session === invitation) this.session = undefined;
        this.events.ended();
      }
    });
    const identity = invitation.remoteIdentity;
    const { peer, phone } = sipCaller(
      identity.uri.user,
      identity.displayName,
      invitation.request.getHeader(OUTBOUND_CALL_HEADER),
    );
    this.events.ringing(peer, { phone });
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
