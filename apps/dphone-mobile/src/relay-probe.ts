/**
 * How long an answer may wait for this phone's network addresses.
 *
 * On a mobile network audio needs the TURN relay, so the answer must wait for a slow one. Where the network blocks the
 * relay (an office Wi-Fi that reaches the phone system directly) that wait ends in nothing and the caller hears ringing
 * 5 s longer. So the phone asks the relay for an address as soon as a call rings: once it is known to answer, the answer
 * waits in full; the time it has already been silent counts against the wait.
 */
import type { SipCredentialLease } from '../../../packages/device-protocol/src/protocol';

type IceServers = SipCredentialLease['iceServers'];

/** the wait for a relay in all, from the first ring; also sip.js's own default for an answer */
export const RELAY_WAIT_MS = 5_000;
/** what an answer always gets, for the addresses of the phone's own networks */
export const MIN_ICE_WAIT_MS = 1_500;

/** the part of RTCPeerConnection the probe uses */
export interface ProbeConnection {
  onicecandidate: ((event: { candidate: unknown }) => void) | null;
  createDataChannel(label: string): unknown;
  createOffer(): Promise<unknown>;
  setLocalDescription(offer: unknown): Promise<void>;
  close(): void;
}

export class RelayProbe {
  private answered = false;
  private readonly startedAt: number;
  private connection: ProbeConnection | undefined;

  constructor(
    iceServers: IceServers,
    connect: (config: { iceServers: IceServers; iceTransportPolicy: 'relay' }) => ProbeConnection,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
    try {
      const connection = connect({ iceServers, iceTransportPolicy: 'relay' });
      this.connection = connection;
      connection.onicecandidate = ({ candidate }) => {
        if (!candidate) return;
        // only relay candidates are gathered: any candidate means the relay answered
        this.answered = true;
        this.stop();
      };
      connection.createDataChannel('probe');
      connection
        .createOffer()
        .then((offer) => (this.connection ? connection.setLocalDescription(offer) : undefined))
        .catch(() => this.stop());
    } catch {
      this.stop();
    }
  }

  /** how long an answer given now may wait for addresses */
  waitMs(): number {
    if (this.answered) return RELAY_WAIT_MS;
    return Math.max(MIN_ICE_WAIT_MS, RELAY_WAIT_MS - (this.now() - this.startedAt));
  }

  stop(): void {
    const { connection } = this;
    this.connection = undefined;
    if (!connection) return;
    connection.onicecandidate = null;
    connection.close();
  }
}
