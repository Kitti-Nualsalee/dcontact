/**
 * Taking work in D-Phone desktop (#1340, ADR-039 §5): the work session lease with surface `dphone`, this computer as
 * its voice device, the Agent's state and the call waiting for a wrap-up. The same flow as the phone app (#1115), so an
 * Agent can work with D-Phone alone, without Workspace open. The app never takes the lease by itself: the Agent
 * presses "start" (or "move here" after confirming), so Workspace in a browser is not pushed aside by surprise.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceSnapshot, SocketLike } from '@d-contact/device-protocol/client';
import {
  AgentApiError,
  createAgentApi,
  type AgentApi,
  type AgentSnapshot,
  type Disposition,
  type DispositionChoices,
  type NotReadyReason,
} from '../../../../packages/agent-work/src/agent-api';
import {
  agentNotFound,
  LeaseLink,
  type WorkSessionState,
} from '../../../../packages/agent-work/src/lease-link';
import { bridgeFetch } from './api-fetch';

const POLL_MS = 5_000;
const ATTACH_RETRY_MS = 5_000;

export type StateChange =
  { state: 'AVAILABLE' } | { state: 'OFFLINE' } | { state: 'BREAK'; reasonCode?: string };

export interface Work {
  lease: WorkSessionState;
  snapshot: AgentSnapshot | undefined;
  reasons: NotReadyReason[];
  /** the tenant's agent policy makes the Agent choose a reason when going Not Ready */
  reasonRequired: boolean;
  /** whether the reasons and the policy are read: Not Ready is offered only from `ready` */
  policy: 'loading' | 'ready' | 'error';
  loadPolicy(): void;
  /** a call or wrap-up is open: the state cannot change and the lease is not given up */
  busy: boolean;
  /** the last failed action, as a server code */
  error: string | undefined;
  pending: boolean;
  /** a call of this Agent waits for its wrap-up (here, or left by an earlier run of the app) */
  wrapupDue: boolean;
  /** the holder is this app itself (work left from before it was closed): it can resume without moving */
  holderIsThisApp: boolean;
  /** the server has no Agent for this user (404 AGENT_NOT_FOUND) */
  noAgent: boolean;
  /** the server has answered whether there is an Agent: until then the card waits, so nothing jumps */
  agentKnown: boolean;
  start(): void;
  moveHere(): void;
  stop(): Promise<boolean>;
  /** resolves true when the server took the change */
  setState(next: StateChange): Promise<boolean>;
  wrapup(
    outcome: { disposition?: Disposition; dispositionId?: string },
    note: string,
    /** AM2.2: the queue's time limit passed */
    timedOut?: boolean,
  ): Promise<boolean>;
  /** AM3: the results of this work's queue; null when the deployment has none */
  dispositionChoices(interactionId: string): Promise<DispositionChoices | null>;
  /** gives the lease back when idle and stops; for sign-out and quit */
  close(): Promise<void>;
}

export function useWork(props: {
  /** false for a Phone-line-only user: no work session, no Agent state */
  enabled: boolean;
  apiUrl: string;
  device: DeviceSnapshot | undefined;
}): Work {
  const { enabled, apiUrl, device } = props;
  const bridge = window.dphone;
  const [ownLeaseId, setOwnLeaseId] = useState<string | null>(null);
  const [lease, setLease] = useState<WorkSessionState>({ phase: 'idle' });
  const [snapshot, setSnapshot] = useState<AgentSnapshot>();
  const [reasons, setReasons] = useState<NotReadyReason[]>([]);
  const [reasonRequired, setReasonRequired] = useState(true);
  const [policy, setPolicy] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [noAgent, setNoAgent] = useState(false);
  const [agentKnown, setAgentKnown] = useState(false);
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
    const authorizedFetch = bridgeFetch(bridge.api, apiUrl);
    api.current = createAgentApi({ apiUrl, authorizedFetch });
    const created: LeaseLink = new LeaseLink({
      apiUrl,
      authorizedFetch: async (url, init) => {
        const response = await authorizedFetch(url, init).catch((failure: unknown) => {
          // offline: show the card with its own retry rather than nothing
          if (link.current === created) setAgentKnown(true);
          throw failure;
        });
        // an answer for a link this effect has replaced says nothing about the current session
        if (link.current !== created) return response;
        const missing = await agentNotFound(response);
        setAgentKnown(true);
        if (missing) {
          setNoAgent(true);
          created.stop();
        }
        return response;
      },
      accessToken: async () => (await bridge.accessToken(false)) ?? undefined,
      // the browser WebSocket has the SocketLike shape; its handler types are just narrower
      openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      randomId: () => crypto.randomUUID(),
      busy: () => busy.current,
      onState: setLease,
      onEvent: () => void read(),
    });
    link.current = created;
    setNoAgent(false);
    setAgentKnown(false);
    created.start();
    const offToken = bridge.onAccessToken((token) => created.tokenRefreshed(token));
    return () => {
      offToken();
      created.stop();
      if (link.current === created) link.current = undefined;
      api.current = undefined;
    };
  }, [enabled, apiUrl, bridge, read]);

  const held = lease.phase === 'held' ? lease.lease.leaseId : undefined;
  const loadPolicy = useCallback(() => {
    setPolicy('loading');
    void api.current?.notReadyPolicy().then(
      (next) => {
        setReasons(next.reasons);
        setReasonRequired(next.reasonRequired);
        setPolicy('ready');
      },
      () => setPolicy('error'),
    );
  }, []);

  useEffect(() => {
    void bridge.ownLease().then(setOwnLeaseId, () => undefined);
  }, [bridge]);
  useEffect(() => {
    // remember the lease while held; forget it once this app stopped or lost it (the holder is someone else then)
    if (held) {
      setOwnLeaseId(held);
      void bridge.setOwnLease(held);
    } else if (lease.phase === 'standby' && lease.holder?.leaseId !== ownLeaseId && ownLeaseId) {
      setOwnLeaseId(null);
      void bridge.setOwnLease(null);
    }
  }, [bridge, held, lease, ownLeaseId]);
  // a call or wrap-up that an earlier run of this app left behind: only the lease this app itself held counts, since
  // the phone app holds `dphone` leases too and its calls are not ours to finish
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
    if (held) loadPolicy();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [held, watch, read, loadPolicy]);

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
    reasonRequired,
    policy,
    loadPolicy,
    busy: busy.current,
    error,
    pending,
    wrapupDue: watch !== undefined && snapshot?.interaction?.state === 'WRAPUP',
    holderIsThisApp:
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
        wrapupCommand.current = { interactionId: interaction.id, commandId: crypto.randomUUID() };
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
  };
}
