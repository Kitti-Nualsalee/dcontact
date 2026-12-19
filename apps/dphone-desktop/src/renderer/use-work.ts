/**
 * Taking work in D-Phone desktop (#1340, ADR-039 §5): the work session lease with surface `dphone`, this computer as
 * its voice device, the Agent's state and the call waiting for a wrap-up. The same flow as the phone app (#1115), so an
 * Agent can work with D-Phone alone, without Workspace open. The app never takes the lease by itself: the Agent
 * presses "start" (or "move here" after confirming), so Workspace in a browser is not pushed aside by surprise.
 */
import { nextStopError } from './stop-error';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceSnapshot, SocketLike } from '@d-contact/device-protocol/client';
import {
  AgentApiError,
  createAgentApi,
  type AgentApi,
  type AgentSnapshot,
  type ChatWrapup,
  type Disposition,
  type DispositionChoices,
  type NotReadyReason,
  type WrapupPolicy,
} from '../../../../packages/agent-work/src/agent-api';
import {
  agentNotFound,
  LeaseLink,
  type WorkSessionState,
} from '../../../../packages/agent-work/src/lease-link';
import { bridgeFetch } from './api-fetch';
import { WorkReader } from './work-reader';

const POLL_MS = 5_000;
/** a call is in hand: its end (and the wrap-up that follows) shows within about a second of the server knowing it */
const CALL_POLL_MS = 1_500;
/** while another place has the work: how soon the Work tab learns that it let go */
const STANDBY_MS = 5_000;
const ATTACH_RETRY_MS = 5_000;

export type StateChange =
  { state: 'AVAILABLE' } | { state: 'OFFLINE' } | { state: 'BREAK'; reasonCode?: string };

/** one piece of work waiting for its result: the call in hand, or a chat the Agent has not closed yet */
export interface WrapupItem {
  id: string;
  kind: 'voice' | 'chat';
  /** the caller's number, or the chat's label */
  who: string | null;
  policy: WrapupPolicy;
}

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
  /** #1340 the wrap-up shown now, and how many wait in all (this one included) */
  wrapupItem: WrapupItem | undefined;
  wrapupCount: number;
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
  /** the call in hand is one of the user's own Phone number: not customer work */
  phoneCall?: boolean;
}): Work {
  const { enabled, apiUrl, device, phoneCall = false } = props;
  const bridge = window.dphone;
  const [ownLeaseId, setOwnLeaseId] = useState<string | null>(null);
  const [lease, setLease] = useState<WorkSessionState>({ phase: 'idle' });
  const [snapshot, setSnapshot] = useState<AgentSnapshot>();
  const [chatWrapups, setChatWrapups] = useState<ChatWrapup[]>([]);
  const [reasons, setReasons] = useState<NotReadyReason[]>([]);
  const [reasonRequired, setReasonRequired] = useState(true);
  const [policy, setPolicy] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [noAgent, setNoAgent] = useState(false);
  const [agentKnown, setAgentKnown] = useState(false);
  const deviceRef = useRef(device);
  deviceRef.current = device;
  const link = useRef<LeaseLink | undefined>(undefined);
  const api = useRef<AgentApi | undefined>(undefined);
  const busy = useRef(false);
  const attachedFor = useRef<string | undefined>(undefined);
  const [attachTry, setAttachTry] = useState(0);
  const wrapupCommand = useRef<{ interactionId: string; commandId: string } | undefined>(undefined);

  busy.current =
    (device !== undefined && device.call !== 'IDLE') ||
    (snapshot?.interaction !== null && snapshot?.interaction !== undefined) ||
    chatWrapups.length > 0;

  // one read at a time; answers of reads started before the watched work changed are dropped
  const reader = useRef<WorkReader | undefined>(undefined);
  reader.current ??= new WorkReader(() => api.current, {
    snapshot: setSnapshot,
    chats: setChatWrapups,
  });
  const read = useCallback((fast = false) => reader.current!.read(fast), []);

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
      // #1340 only a device that is connected can be attached by the server; otherwise it attaches later as before
      voiceDeviceId: () =>
        deviceRef.current?.connection === 'ONLINE' ? deviceRef.current.deviceId : undefined,
      onState: setLease,
      onEvent: () => void read(),
      standbyMs: STANDBY_MS,
    });
    link.current = created;
    setNoAgent(false);
    setAgentKnown(false);
    created.start();
    const offToken = bridge.onAccessToken((token) => created.tokenRefreshed(token));
    // coming back to the window: read who holds the work now, not at the next round
    const recheck = () => {
      // only while another place holds the work: a read during a takeover could undo the lease just won
      const { phase } = created.client.current();
      if (document.visibilityState !== 'hidden' && (phase === 'standby' || phase === 'error'))
        void created.refresh();
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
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

  // a call is in hand (or about to be): its end must show quickly, so the state is read more often then
  const inHand =
    snapshot?.interaction?.state === 'ASSIGNED' || snapshot?.interaction?.state === 'ACTIVE';
  const fast = (device !== undefined && device.call !== 'IDLE' && !phoneCall) || inHand;

  // while working here (or finishing what was left): the state is read regularly
  useEffect(() => {
    if (!held) attachedFor.current = undefined;
    if (!watch) {
      reader.current?.reset();
      setSnapshot(undefined);
      setChatWrapups([]);
      return;
    }
    reader.current?.reset();
    void read();
    if (held) loadPolicy();
    const timer = setInterval(() => void read(fast), fast ? CALL_POLL_MS : POLL_MS);
    return () => clearInterval(timer);
  }, [held, watch, fast, read, loadPolicy]);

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

  // the call in hand comes first; chats wait behind it, oldest first, and only when no call is in hand
  const voice = snapshot?.interaction;
  const item: WrapupItem | undefined =
    watch === undefined
      ? undefined
      : voice?.state === 'WRAPUP'
        ? { id: voice.id, kind: 'voice', who: voice.caller, policy: voice.wrapupPolicy }
        : !voice && chatWrapups[0]
          ? {
              id: chatWrapups[0].id,
              kind: 'chat',
              who: chatWrapups[0].label || null,
              policy: 'VOICE_NOTE_V1',
            }
          : undefined;
  const wrapupCount =
    watch === undefined ? 0 : (voice?.state === 'WRAPUP' ? 1 : 0) + chatWrapups.length;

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
    wrapupDue: item !== undefined,
    wrapupItem: item,
    wrapupCount,
    holderIsThisApp:
      lease.phase === 'standby' && !!ownLeaseId && lease.holder?.leaseId === ownLeaseId,
    noAgent,
    agentKnown,
    start: () => void link.current?.acquire(),
    moveHere: () => void link.current?.takeover(),
    stop: async () => {
      const released = (await link.current?.release()) ?? false;
      setError((previous) =>
        nextStopError(previous, released, !!link.current?.leaseId(), busy.current),
      );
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
      if (!item || !api.current) return false;
      // one command id per call: a retry after a timeout is the same wrap-up, not a second one
      if (wrapupCommand.current?.interactionId !== item.id)
        wrapupCommand.current = { interactionId: item.id, commandId: crypto.randomUUID() };
      const { commandId } = wrapupCommand.current;
      return act(() =>
        api.current!.wrapup({
          interactionId: item.id,
          policy: item.policy,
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
