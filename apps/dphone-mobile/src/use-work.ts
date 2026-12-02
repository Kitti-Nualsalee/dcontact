/**
 * Taking work on the phone (#1115): the work session lease, this phone as its voice device, the Agent's state and
 * the call waiting for a wrap-up. The phone never takes the lease by itself; the Agent presses "start" (or "move
 * here" after confirming) so Workspace on a computer is not pushed aside by surprise.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Crypto from 'expo-crypto';
import type { DeviceSnapshot, SocketLike } from '../../../packages/device-protocol/src/client';
import {
  AgentApiError,
  createAgentApi,
  type AgentApi,
  type AgentSnapshot,
  type Disposition,
  type NotReadyReason,
} from './agent-api';
import { LeaseLink, type WorkSessionState } from './lease-link';
import type { MobileSession } from './session';

const POLL_MS = 5_000;

export type StateChange =
  { state: 'AVAILABLE' } | { state: 'OFFLINE' } | { state: 'BREAK'; reasonCode: string };

export interface Work {
  lease: WorkSessionState;
  snapshot: AgentSnapshot | undefined;
  reasons: NotReadyReason[];
  /** the last failed action, as a server code */
  error: string | undefined;
  pending: boolean;
  start(): void;
  moveHere(): void;
  stop(): Promise<boolean>;
  /** resolves true when the server took the change */
  setState(next: StateChange): Promise<boolean>;
  wrapup(disposition: Disposition, note: string): Promise<boolean>;
  /** gives the lease back when idle and stops; for sign-out and change of setup */
  close(): Promise<void>;
  tokenRefreshed(accessToken: string): void;
}

export function useWork(props: {
  apiUrl: string;
  session: MobileSession;
  device: DeviceSnapshot | undefined;
}): Work {
  const { apiUrl, session, device } = props;
  const [lease, setLease] = useState<WorkSessionState>({ phase: 'idle' });
  const [snapshot, setSnapshot] = useState<AgentSnapshot>();
  const [reasons, setReasons] = useState<NotReadyReason[]>([]);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const link = useRef<LeaseLink | undefined>(undefined);
  const api = useRef<AgentApi | undefined>(undefined);
  const busy = useRef(false);
  const attachedFor = useRef<string | undefined>(undefined);
  const wrapupCommand = useRef<{ interactionId: string; commandId: string } | undefined>(undefined);

  busy.current =
    (device !== undefined && device.call !== 'IDLE') ||
    (snapshot?.interaction !== null && snapshot?.interaction !== undefined);

  const read = useCallback(async () => {
    const current = api.current;
    if (!current) return;
    try {
      setSnapshot(await current.snapshot());
    } catch {
      // the next round tries again; the screen keeps the last known state
    }
  }, []);

  useEffect(() => {
    const authorizedFetch = async (url: string, init: RequestInit) => {
      const token = await session.accessToken();
      if (!token) throw new AgentApiError(401, 'SIGNED_OUT');
      return fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
    };
    api.current = createAgentApi({ apiUrl, authorizedFetch });
    const created = new LeaseLink({
      apiUrl,
      authorizedFetch,
      accessToken: () => session.accessToken(),
      // React Native's WebSocket has the SocketLike shape; its handler types are just narrower
      openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      randomId: () => Crypto.randomUUID(),
      busy: () => busy.current,
      onState: setLease,
      onEvent: () => void read(),
    });
    link.current = created;
    created.start();
    return () => {
      created.stop();
      if (link.current === created) link.current = undefined;
      api.current = undefined;
    };
  }, [apiUrl, session, read]);

  const held = lease.phase === 'held' ? lease.lease.leaseId : undefined;

  // while working here: this phone is the voice device of the lease, and the state is read regularly
  useEffect(() => {
    if (!held) {
      attachedFor.current = undefined;
      setSnapshot(undefined);
      return;
    }
    void read();
    void api.current
      ?.notReadyReasons()
      .then(setReasons)
      .catch(() => undefined);
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [held, read]);

  const deviceId = device?.deviceId;
  const online = device?.connection === 'ONLINE';
  useEffect(() => {
    if (!held || !deviceId || !online || attachedFor.current === held) return;
    attachedFor.current = held;
    api.current?.attachDevice(held, deviceId).then(
      () => setError(undefined),
      (failure: unknown) => {
        attachedFor.current = undefined;
        setError(failure instanceof AgentApiError ? failure.code : 'REQUEST_FAILED');
      },
    );
  }, [held, deviceId, online]);

  // a call that just ended moves to wrap-up: read it now instead of waiting for the next round
  const call = device?.call;
  useEffect(() => {
    if (held && call === 'IDLE') void read();
  }, [held, call, read]);

  const act = async (work: () => Promise<void>) => {
    setPending(true);
    setError(undefined);
    try {
      await work();
      await read();
    } catch (failure) {
      setError(failure instanceof AgentApiError ? failure.code : 'REQUEST_FAILED');
      throw failure;
    } finally {
      setPending(false);
    }
  };

  return {
    lease,
    snapshot,
    reasons,
    error,
    pending,
    start: () => void link.current?.acquire(),
    moveHere: () => void link.current?.takeover(),
    stop: async () => (await link.current?.release()) ?? false,
    setState: (next) =>
      act(async () => {
        if (!held || !api.current) throw new AgentApiError(409, 'WORK_SESSION_CHANGED');
        await api.current.setState(held, next);
      }).then(
        () => true,
        () => false,
      ),
    wrapup: async (disposition, note) => {
      const interaction = snapshot?.interaction;
      if (!interaction || !api.current) return false;
      // one command id per call: a retry after a timeout is the same wrap-up, not a second one
      if (wrapupCommand.current?.interactionId !== interaction.id)
        wrapupCommand.current = { interactionId: interaction.id, commandId: Crypto.randomUUID() };
      const { commandId } = wrapupCommand.current;
      return act(() =>
        api.current!.wrapup({ interactionId: interaction.id, disposition, note, commandId }),
      ).then(
        () => true,
        () => false,
      );
    },
    close: async () => {
      await link.current?.release().catch(() => false);
      link.current?.stop();
    },
    tokenRefreshed: (accessToken) => link.current?.tokenRefreshed(accessToken),
  };
}
