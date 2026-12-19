/**
 * Taking work on the phone (#1115): the work session lease, this phone as its voice device, the Agent's state and
 * the call waiting for a wrap-up. The phone never takes the lease by itself; the Agent presses "start" (or "move
 * here" after confirming) so Workspace on a computer is not pushed aside by surprise.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Crypto from 'expo-crypto';
import { AppState } from 'react-native';
import type { DeviceSnapshot, SocketLike } from '../../../packages/device-protocol/src/client';
import {
  AgentApiError,
  createAgentApi,
  type AgentApi,
  type AgentSnapshot,
  type Disposition,
  type DispositionChoices,
  type NotReadyReason,
} from './agent-api';
import { authorizedFetchFor } from './authorized-fetch';
import { serverCustomerWork } from './capabilities';
import { agentNotFound, LeaseLink, type WorkSessionState } from './lease-link';
import type { MobileSession } from './session';

const POLL_MS = 5_000;
const ATTACH_RETRY_MS = 5_000;

export type StateChange =
  { state: 'AVAILABLE' } | { state: 'OFFLINE' } | { state: 'BREAK'; reasonCode: string };

export interface Work {
  lease: WorkSessionState;
  snapshot: AgentSnapshot | undefined;
  reasons: NotReadyReason[];
  /** the last failed action, as a server code */
  error: string | undefined;
  pending: boolean;
  /**
   * a call of this Agent waits for its wrap-up here: while this phone holds the lease, or when a D-Phone lease is kept
   * busy by it (the app was closed during the call or wrap-up; `wrapup` needs no lease)
   */
  wrapupDue: boolean;
  /** the holder is this phone itself (work left from before the app was closed): it can resume without moving */
  holderIsThisPhone: boolean;
  /**
   * #1112: the server has no Agent for this user (404 AGENT_NOT_FOUND): a user with a Phone number and no customer
   * work; the app shows the Phone line only, and stops asking
   */
  noAgent: boolean;
  /** the server has answered whether there is an Agent: until then the work card and tab wait, so nothing jumps */
  agentKnown: boolean;
  start(): void;
  moveHere(): void;
  stop(): Promise<boolean>;
  /** resolves true when the server took the change */
  setState(next: StateChange): Promise<boolean>;
  /** the outcome is the legacy kind, a tenant disposition, or neither (the queue default applies) */
  wrapup(
    outcome: { disposition?: Disposition; dispositionId?: string },
    note: string,
    /** AM2.2: the queue's time limit passed */
    timedOut?: boolean,
  ): Promise<boolean>;
  /** AM3: the results of this work's queue; null when the deployment has none */
  dispositionChoices(interactionId: string): Promise<DispositionChoices | null>;
  /** gives the lease back when idle and stops; for sign-out and change of setup */
  close(): Promise<void>;
  tokenRefreshed(accessToken: string): void;
}

export function useWork(props: {
  /** false for a Phone-only user (#1112): no work session, no Agent state */
  enabled: boolean;
  apiUrl: string;
  session: MobileSession;
  device: DeviceSnapshot | undefined;
  /** where this phone remembers the lease it held, so a restart does not call it "another D-Phone" */
  ownLease: { load(): Promise<string | null>; save(leaseId: string | null): void };
}): Work {
  const { enabled, apiUrl, session, device, ownLease } = props;
  const [ownLeaseId, setOwnLeaseId] = useState<string | null>(null);
  const ownLeaseRef = useRef(ownLease);
  ownLeaseRef.current = ownLease;
  const [lease, setLease] = useState<WorkSessionState>({ phase: 'idle' });
  const [snapshot, setSnapshot] = useState<AgentSnapshot>();
  const [reasons, setReasons] = useState<NotReadyReason[]>([]);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [noAgent, setNoAgent] = useState(false);
  const [agentKnown, setAgentKnown] = useState(false);
  /** bumped when the app comes back with no Agent: an admin may have made the user an Agent meanwhile */
  const [agentCheck, setAgentCheck] = useState(0);
  const link = useRef<LeaseLink | undefined>(undefined);
  const api = useRef<AgentApi | undefined>(undefined);
  const busy = useRef(false);
  const attachedFor = useRef<string | undefined>(undefined);
  const [attachTry, setAttachTry] = useState(0);
  /** answers to older reads are dropped, so a slow read cannot bring back a state that has moved on */
  const readSeq = useRef(0);
  const wrapupCommand = useRef<{ interactionId: string; commandId: string } | undefined>(undefined);

  busy.current =
    (device !== undefined && device.call !== 'IDLE') ||
    (snapshot?.interaction !== null && snapshot?.interaction !== undefined);

  const read = useCallback(async () => {
    const current = api.current;
    if (!current) return;
    const seq = ++readSeq.current;
    try {
      const next = await current.snapshot();
      if (seq === readSeq.current) setSnapshot(next);
    } catch {
      // the next round tries again; the screen keeps the last known state
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const authorizedFetch = authorizedFetchFor(session);
    api.current = createAgentApi({ apiUrl, authorizedFetch });
    const created: LeaseLink = new LeaseLink({
      apiUrl,
      authorizedFetch: async (url, init) => {
        const response = await authorizedFetch(url, init).catch((error: unknown) => {
          // offline: show the work card with its own retry rather than nothing
          if (link.current === created) setAgentKnown(true);
          throw error;
        });
        // an answer for a link this effect has replaced says nothing about the current session
        if (link.current !== created) return response;
        const missing = await agentNotFound(response);
        setAgentKnown(true);
        if (missing) {
          setNoAgent(true);
          // asking again cannot help until the app comes back: the user has a Phone line only
          created.stop();
        }
        return response;
      },
      accessToken: () => session.accessToken(),
      // React Native's WebSocket has the SocketLike shape; its handler types are just narrower
      openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      randomId: () => Crypto.randomUUID(),
      busy: () => busy.current,
      onState: setLease,
      onEvent: () => void read(),
    });
    link.current = created;
    setNoAgent(false);
    setAgentKnown(false);
    created.start();
    // #1164: the server says whether this user has customer work; the link starts at once so a slow answer does
    // not hold customer work back, and stops if there is none. When the server does not say, the lease link's
    // 404 AGENT_NOT_FOUND is the signal as before
    void serverCustomerWork(apiUrl, authorizedFetch).then((customerWork) => {
      if (link.current !== created || customerWork !== false) return;
      created.stop();
      setAgentKnown(true);
      setNoAgent(true);
    });
    return () => {
      created.stop();
      if (link.current === created) link.current = undefined;
      api.current = undefined;
    };
  }, [enabled, apiUrl, session, read, agentCheck]);

  useEffect(() => {
    if (!noAgent) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') setAgentCheck((n) => n + 1);
    });
    return () => subscription.remove();
  }, [noAgent]);

  const held = lease.phase === 'held' ? lease.lease.leaseId : undefined;

  useEffect(() => {
    void ownLeaseRef.current.load().then(setOwnLeaseId, () => undefined);
  }, []);
  useEffect(() => {
    // remember the lease while held; forget it once this phone stopped or lost it (the holder is someone else then)
    if (held) {
      setOwnLeaseId(held);
      ownLeaseRef.current.save(held);
    } else if (lease.phase === 'standby' && lease.holder?.leaseId !== ownLeaseId && ownLeaseId) {
      setOwnLeaseId(null);
      ownLeaseRef.current.save(null);
    }
  }, [held, lease, ownLeaseId]);
  // a D-Phone lease kept by a call or wrap-up that this app may have left behind when it was closed
  // only the lease this phone itself held: another D-Phone (the desktop app) holds `dphone` leases too
  const leftBusy =
    lease.phase === 'standby' &&
    !!ownLeaseId &&
    lease.holder?.leaseId === ownLeaseId &&
    lease.holder.busy;
  const watch = held ?? (leftBusy ? 'left-busy' : undefined);

  // while working here (or finishing what was left): the state is read regularly
  useEffect(() => {
    if (!held) attachedFor.current = undefined;
    if (!watch) {
      readSeq.current += 1;
      setSnapshot(undefined);
      return;
    }
    readSeq.current += 1;
    void read();
    if (held)
      void api.current
        ?.notReadyReasons()
        .then(setReasons)
        .catch(() => undefined);
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [held, watch, read]);

  const deviceId = device?.deviceId;
  const online = device?.connection === 'ONLINE';
  useEffect(() => {
    if (!held || !deviceId || !online || attachedFor.current === held) return;
    attachedFor.current = held;
    let retry: ReturnType<typeof setTimeout> | undefined;
    api.current?.attachDevice(held, deviceId).then(
      () => setError(undefined),
      (failure: unknown) => {
        attachedFor.current = undefined;
        const code = failure instanceof AgentApiError ? failure.code : 'REQUEST_FAILED';
        setError(code);
        if (code === 'WORK_SESSION_CHANGED') link.current?.lost();
        // a timeout or a device that is still connecting: try again shortly
        else retry = setTimeout(() => setAttachTry((value) => value + 1), ATTACH_RETRY_MS);
      },
    );
    return () => {
      if (retry) clearTimeout(retry);
    };
  }, [held, deviceId, online, attachTry]);

  // a call that starts shows who it is with, one that ends moves to wrap-up: read now, not in the next round
  const call = device?.call;
  useEffect(() => {
    if (held && call) void read();
  }, [held, call, read]);

  const act = async (work: () => Promise<void>) => {
    setPending(true);
    setError(undefined);
    try {
      await work();
      await read();
    } catch (failure) {
      const code = failure instanceof AgentApiError ? failure.code : 'REQUEST_FAILED';
      setError(code);
      // the server no longer knows this lease: stop work here instead of failing every action
      if (code === 'WORK_SESSION_CHANGED') link.current?.lost();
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
    wrapupDue: watch !== undefined && snapshot?.interaction?.state === 'WRAPUP',
    holderIsThisPhone:
      lease.phase === 'standby' && !!ownLeaseId && lease.holder?.leaseId === ownLeaseId,
    noAgent,
    agentKnown,
    start: () => void link.current?.acquire(),
    moveHere: () => void link.current?.takeover(),
    stop: async () => {
      const released = (await link.current?.release()) ?? false;
      if (!released && link.current?.leaseId())
        setError(busy.current ? 'WORK_SESSION_BUSY' : 'STOP_FAILED');
      return released;
    },
    setState: (next) =>
      act(async () => {
        if (!held || !api.current) throw new AgentApiError(409, 'WORK_SESSION_CHANGED');
        await api.current.setState(held, next);
      }).then(
        () => true,
        () => false,
      ),
    dispositionChoices: (interactionId) => {
      if (!api.current) return Promise.resolve(null);
      return api.current.dispositionChoices(interactionId);
    },
    wrapup: async (outcome, note, timedOut) => {
      const interaction = snapshot?.interaction;
      if (!interaction || !api.current) return false;
      // one command id per call: a retry after a timeout is the same wrap-up, not a second one
      if (wrapupCommand.current?.interactionId !== interaction.id)
        wrapupCommand.current = { interactionId: interaction.id, commandId: Crypto.randomUUID() };
      const { commandId } = wrapupCommand.current;
      return act(() =>
        api.current!.wrapup({
          interactionId: interaction.id,
          policy: interaction.wrapupPolicy,
          ...outcome,
          note,
          commandId,
          timedOut,
        }),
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
