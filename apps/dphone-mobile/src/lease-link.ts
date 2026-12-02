/**
 * The phone takes work itself (#1115, ADR-039 §5): it holds the Agent's work session lease with surface `dphone`.
 * The lease rules are Workspace's own client (`apps/workspace/src/work-session.ts`): one lease per Agent, "move here"
 * only after the user confirms and only when the other place has no call or wrap-up. This file adds what the phone
 * needs around it: the workspace session socket that carries `auth:connect` and the heartbeats while the lease is
 * held, reconnecting while it is still held, and handing every other socket event to the caller.
 */
import type { SocketLike } from '../../../packages/device-protocol/src/client';
import {
  createWorkSessionApi,
  WorkSessionClient,
  type WorkSessionState,
  type WorkSessionTimers,
} from '../../workspace/src/work-session';

export type { WorkSessionState } from '../../workspace/src/work-session';

export interface LeaseLinkOptions {
  apiUrl: string;
  /** a fetch that adds the current access token */
  authorizedFetch(url: string, init: RequestInit): Promise<Response>;
  accessToken(): Promise<string | undefined>;
  openSocket(url: string): SocketLike;
  randomId(): string;
  /** a call or wrap-up is in hand here: the lease is not given up then */
  busy(): boolean;
  onState(state: WorkSessionState): void;
  /** socket events that are not about the lease (e.g. `voice_device.changed`) */
  onEvent?(event: unknown): void;
  timers?: WorkSessionTimers;
  reconnectMs?: number;
}

/** `ws(s)://<api>/api/v1/workspace-session` */
export function sessionSocketUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/api/v1/workspace-session';
  url.search = '';
  url.hash = '';
  return url.toString();
}

export class LeaseLink {
  readonly client: WorkSessionClient;
  private socket: SocketLike | undefined;
  private detach: (() => void) | undefined;
  private reconnect: unknown;
  private stopped = false;
  private readonly timers: WorkSessionTimers;

  constructor(private readonly options: LeaseLinkOptions) {
    this.timers = options.timers ?? {
      setInterval: (handler, ms) => setInterval(handler, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
      setTimeout: (handler, ms) => setTimeout(handler, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.client = new WorkSessionClient({
      surface: 'dphone',
      api: createWorkSessionApi({
        baseUrl: options.apiUrl,
        accessToken: () => undefined,
        authorizedFetch: options.authorizedFetch,
      }),
      busy: options.busy,
      timers: this.timers,
    });
    this.client.subscribe((state) => {
      options.onState(state);
      this.sync(state);
    });
  }

  /** reads who holds the lease; never takes it by itself (Workspace on the computer may be working) */
  start(): void {
    this.stopped = false;
    void this.client.start({ autoAcquire: false });
  }

  acquire(): Promise<void> {
    return this.client.acquire();
  }

  /** "move work to this phone" after the user confirmed */
  takeover(): Promise<void> {
    return this.client.takeover();
  }

  refresh(): Promise<void> {
    return this.client.refresh();
  }

  /** gives the lease back when idle; false when a call or wrap-up keeps it */
  release(): Promise<boolean> {
    return this.client.releaseIdle();
  }

  leaseId(): string | undefined {
    return this.client.leaseId();
  }

  /** the session socket checks the token too: hand it each refreshed one */
  tokenRefreshed(accessToken: string): void {
    this.send({ type: 'auth:refresh', accessToken });
  }

  stop(): void {
    this.stopped = true;
    this.client.stop();
    this.close();
  }

  private sync(state: WorkSessionState): void {
    if (state.phase === 'held') {
      if (!this.socket) this.open(state.lease.leaseId);
    } else this.close();
  }

  private open(leaseId: string): void {
    this.clearReconnect();
    const socket = this.options.openSocket(sessionSocketUrl(this.options.apiUrl));
    this.socket = socket;
    socket.onopen = () => {
      void this.options.accessToken().then((accessToken) => {
        if (this.socket !== socket) return;
        if (!accessToken) {
          socket.close(1000);
          return;
        }
        socket.send(
          JSON.stringify({
            type: 'auth:connect',
            accessToken,
            tabId: this.options.randomId(),
            leaseId,
          }),
        );
        // heartbeats only after auth:connect: the server closes a socket that beats before it is bound
        this.detach = this.client.attachSocket({ send: (message) => this.send(message) });
      });
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!this.client.handleSocketEvent(parsed)) this.options.onEvent?.(parsed);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.detach?.();
      this.detach = undefined;
      this.client.handleSocketClosed(event.code);
      // still holding the lease (a dropped network): connect again before it runs out
      const current = this.client.current();
      if (!this.stopped && current.phase === 'held') {
        this.reconnect = this.timers.setTimeout(() => {
          this.reconnect = undefined;
          const now = this.client.current();
          if (!this.stopped && now.phase === 'held' && !this.socket) this.open(now.lease.leaseId);
        }, this.options.reconnectMs ?? 3_000);
      }
    };
    socket.onerror = () => undefined;
  }

  private send(message: object): void {
    const socket = this.socket;
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  private close(): void {
    this.clearReconnect();
    this.detach?.();
    this.detach = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onclose = null;
      socket.close(1000);
    }
  }

  private clearReconnect(): void {
    if (this.reconnect !== undefined) this.timers.clearTimeout(this.reconnect);
    this.reconnect = undefined;
  }
}
