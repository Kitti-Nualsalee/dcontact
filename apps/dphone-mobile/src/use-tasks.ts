/**
 * The Work tab (#1115 round two): callbacks, the preview record in hand and today's finished work. Read while the
 * tab is open (and every 15 seconds); calling needs the work held here and the Agent available, which the server
 * checks again. One command id per callback version, so a retry after a timeout is the same dial.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Crypto from 'expo-crypto';
import { createAgentApi } from './agent-api';
import { authorizedFetchFor } from './authorized-fetch';
import type { MobileSession } from './session';
import {
  createTasksApi,
  inCall,
  taskErrorKey,
  type Callback,
  type DialResult,
  type FinishedWork,
  type PreviewRecord,
  type SkipReason,
  type TaskErrorKey,
  type TasksApi,
  type TodaySummary,
} from './tasks-api';

const POLL_MS = 15_000;

export type TaskNotice =
  | { kind: 'dialed' | 'released' | 'skipped' | 'noRecord' }
  | { kind: 'deferred'; at: string | null }
  | { kind: 'blocked'; reasonCode: string }
  | { kind: 'review' }
  | { kind: 'error'; key: TaskErrorKey };

export interface Tasks {
  /** undefined until the first read; a feature the deployment has off stays empty */
  features: { callbacks: boolean; preview: boolean } | undefined;
  /** undefined until read once: not the same as none */
  callbacks: Callback[] | undefined;
  record: PreviewRecord | null | undefined;
  recent: FinishedWork[];
  today: TodaySummary | undefined;
  loading: boolean;
  /** the first read failed: nothing to show yet */
  loadFailed: boolean;
  /** the last read failed, all or in part: what shows may be old or missing */
  stale: boolean;
  /** the item an action is running for */
  pending: string | undefined;
  notice: TaskNotice | undefined;
  refresh(): void;
  dialCallback(item: Callback): void;
  takeNext(): void;
  dialRecord(identityId: string): void;
  skipRecord(reasonCode: SkipReason): void;
  releaseRecord(): void;
  dismissNotice(): void;
}

const noticeOf = (result: DialResult): TaskNotice =>
  result.status === 'DIALING'
    ? { kind: 'dialed' }
    : result.status === 'DEFERRED'
      ? { kind: 'deferred', at: result.at }
      : result.status === 'BLOCKED'
        ? { kind: 'blocked', reasonCode: result.reasonCode }
        : { kind: 'review' };

export function useTasks(props: {
  apiUrl: string;
  session: MobileSession;
  active: boolean;
}): Tasks {
  const { apiUrl, session, active } = props;
  const api = useRef<TasksApi | undefined>(undefined);
  const agent = useRef<ReturnType<typeof createAgentApi> | undefined>(undefined);
  const [features, setFeatures] = useState<Tasks['features']>();
  const [callbacks, setCallbacks] = useState<Callback[]>();
  const [record, setRecord] = useState<PreviewRecord | null>();
  const [recent, setRecent] = useState<FinishedWork[]>([]);
  const [today, setToday] = useState<TodaySummary>();
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<string>();
  const [notice, setNotice] = useState<TaskNotice>();
  const commands = useRef(new Map<string, string>());
  /** answers to older reads are dropped */
  const readSeq = useRef(0);
  const loaded = useRef(false);

  useEffect(() => {
    const authorizedFetch = authorizedFetchFor(session);
    api.current = createTasksApi({ apiUrl, authorizedFetch });
    agent.current = createAgentApi({ apiUrl, authorizedFetch });
    loaded.current = false;
    return () => {
      api.current = undefined;
      agent.current = undefined;
    };
  }, [apiUrl, session]);

  const read = useCallback(async () => {
    const tasks = api.current;
    const agentApi = agent.current;
    if (!tasks || !agentApi) return;
    const seq = ++readSeq.current;
    if (!loaded.current) setLoading(true);
    try {
      const { features: next } = await agentApi.snapshot();
      // each part stands alone: a failing list does not hide the others
      const [list, held, work, summary] = await Promise.allSettled([
        next.callbacks ? tasks.callbacks() : Promise.resolve([]),
        next.preview ? tasks.heldRecord() : Promise.resolve(null),
        tasks.recentWork(),
        tasks.today(),
      ]);
      if (seq !== readSeq.current) return;
      setFeatures(next);
      if (list.status === 'fulfilled') setCallbacks(list.value);
      if (held.status === 'fulfilled') setRecord(held.value);
      if (work.status === 'fulfilled') setRecent(work.value);
      if (summary.status === 'fulfilled') setToday(summary.value);
      // "calling" goes away once nothing is being called any more (answered elsewhere, not answered, ended)
      if (
        list.status === 'fulfilled' &&
        held.status === 'fulfilled' &&
        !inCall(held.value) &&
        !list.value.some((item) => item.state === 'ORIGINATING')
      )
        setNotice((current) => (current?.kind === 'dialed' ? undefined : current));
      loaded.current = true;
      setLoadFailed(false);
      setStale([list, held, work, summary].some((part) => part.status === 'rejected'));
    } catch {
      if (seq === readSeq.current) {
        if (loaded.current) setStale(true);
        else setLoadFailed(true);
      }
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, read, apiUrl, session]);

  const act = (id: string, work: (tasks: TasksApi) => Promise<TaskNotice | undefined>) => {
    const tasks = api.current;
    if (!tasks || pending) return;
    setPending(id);
    setNotice(undefined);
    work(tasks)
      .then(
        (done) => setNotice(done),
        (failure: unknown) => setNotice({ kind: 'error', key: taskErrorKey(failure) }),
      )
      .finally(() => {
        setPending(undefined);
        void read();
      });
  };

  return {
    features,
    callbacks,
    record,
    recent,
    today,
    loading,
    loadFailed,
    stale,
    pending,
    notice,
    refresh: () => void read(),
    dialCallback: (item) =>
      act(item.id, async (tasks) => {
        const key = `${item.id}:${item.version}`;
        let commandId = commands.current.get(key);
        if (!commandId) {
          commandId = Crypto.randomUUID();
          commands.current.set(key, commandId);
        }
        return noticeOf(await tasks.dialCallback(item, commandId));
      }),
    takeNext: () =>
      act('next', async (tasks) => {
        const next = await tasks.nextRecord();
        setRecord(next);
        return next ? undefined : { kind: 'noRecord' };
      }),
    dialRecord: (identityId) => {
      if (record)
        act(record.id, async (tasks) => noticeOf(await tasks.dialRecord(record, identityId)));
    },
    skipRecord: (reasonCode) => {
      if (record)
        act(record.id, async (tasks) => {
          await tasks.skipRecord(record, reasonCode);
          return { kind: 'skipped' };
        });
    },
    releaseRecord: () => {
      if (record)
        act(record.id, async (tasks) => {
          await tasks.releaseRecord(record);
          return { kind: 'released' };
        });
    },
    dismissNotice: () => setNotice(undefined),
  };
}
