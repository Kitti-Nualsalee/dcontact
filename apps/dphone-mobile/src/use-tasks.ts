/**
 * The Work tab (#1115 round two): callbacks, the preview record in hand and today's finished work. Read while the
 * tab is open (and every 15 seconds); calling needs the work held here and the Agent available, which the server
 * checks again. One command id per callback version, so a retry after a timeout is the same dial.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Crypto from 'expo-crypto';
import { AgentApiError, createAgentApi } from './agent-api';
import type { Dialed } from './call-context';
import { authorizedFetchFor } from './authorized-fetch';
import type { MobileSession } from './session';
import {
  createTasksApi,
  inCall,
  taskErrorKey,
  type Callback,
  type CallbackOptions,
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
  | { kind: 'dialed' | 'released' | 'skipped' | 'noRecord' | 'moved' | 'cancelled' }
  | { kind: 'deferred'; at: string | null }
  | { kind: 'blocked'; reasonCode: string }
  | { kind: 'review' }
  | { kind: 'error'; key: TaskErrorKey };

export type ActionError = TaskErrorKey;
export type OptionsResult =
  { ok: true; options: CallbackOptions } | { ok: false; error: ActionError };
export interface ScheduleInput {
  interactionId: string;
  identityId: string;
  requestedFor: string;
  note: string;
}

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
  /** the last dial that may become a call */
  dialed: Dialed | undefined;
  refresh(): void;
  dialCallback(item: Callback): void;
  cancelCallback(item: Callback): void;
  /** resolves with why it failed when the sheet may try again; otherwise the notice says it */
  rescheduleCallback(item: Callback, requestedFor: string): Promise<ActionError | undefined>;
  /** for the wrap-up of a call; works while the tab is closed */
  callbackOptions(interactionId: string): Promise<OptionsResult>;
  scheduleCallback(input: ScheduleInput): Promise<ActionError | undefined>;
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
  const [dialed, setDialed] = useState<Dialed>();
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

  /** remembered before asking: the phone may ring before the answer arrives */
  const dial = async (target: Omit<Dialed, 'at'>, ask: () => Promise<DialResult>) => {
    setDialed({ ...target, at: Date.now() });
    try {
      const result = await ask();
      if (result.status !== 'DIALING') setDialed(undefined);
      return noticeOf(result);
    } catch (failure) {
      // refused by the server; after a timeout it may still be ringing
      if (failure instanceof AgentApiError) setDialed(undefined);
      throw failure;
    }
  };

  /** one command id per thing asked, so a retry after a timeout is the same command */
  const commandFor = useCallback((...parts: string[]) => {
    const key = JSON.stringify(parts);
    let commandId = commands.current.get(key);
    if (!commandId) {
      commandId = Crypto.randomUUID();
      commands.current.set(key, commandId);
    }
    return commandId;
  }, []);

  const callbackOptions = useCallback(async (interactionId: string): Promise<OptionsResult> => {
    try {
      if (!api.current) return { ok: false, error: 'failed' };
      return { ok: true, options: await api.current.callbackOptions(interactionId) };
    } catch (failure) {
      return { ok: false, error: taskErrorKey(failure) };
    }
  }, []);

  const scheduleCallback = useCallback(
    async (input: ScheduleInput): Promise<ActionError | undefined> => {
      try {
        if (!api.current) return 'failed';
        const { interactionId, identityId, requestedFor, note } = input;
        await api.current.scheduleCallback(
          input,
          commandFor('schedule', interactionId, identityId, requestedFor, note.trim()),
        );
        return undefined;
      } catch (failure) {
        return taskErrorKey(failure);
      }
    },
    [commandFor],
  );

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
    dialed,
    refresh: () => void read(),
    dialCallback: (item) =>
      act(item.id, async (tasks) => {
        const commandId = commandFor('dial', item.id, String(item.version));
        return dial(
          {
            source: 'callback',
            name: item.contactName,
            number: item.number,
            note: item.note,
            campaign: null,
          },
          () => tasks.dialCallback(item, commandId),
        );
      }),
    cancelCallback: (item) =>
      act(item.id, async (tasks) => {
        await tasks.cancelCallback(item, commandFor('cancel', item.id, String(item.version)));
        return { kind: 'cancelled' };
      }),
    rescheduleCallback: async (item, requestedFor) => {
      const tasks = api.current;
      if (!tasks || pending) return 'failed';
      setPending(item.id);
      setNotice(undefined);
      try {
        await tasks.rescheduleCallback(
          item,
          requestedFor,
          commandFor('move', item.id, String(item.version), requestedFor),
        );
        setNotice({ kind: 'moved' });
        return undefined;
      } catch (failure) {
        const key = taskErrorKey(failure);
        if (key !== 'changed' && key !== 'gone') return key;
        // the sheet holds the old callback: close it and show the list with the reason
        setNotice({ kind: 'error', key });
        return undefined;
      } finally {
        setPending(undefined);
        void read();
      }
    },
    callbackOptions,
    scheduleCallback,
    takeNext: () =>
      act('next', async (tasks) => {
        const next = await tasks.nextRecord();
        setRecord(next);
        return next ? undefined : { kind: 'noRecord' };
      }),
    dialRecord: (identityId) => {
      if (record)
        act(record.id, (tasks) =>
          dial(
            {
              source: 'preview',
              name: record.contactName,
              number: record.numbers.find((item) => item.identityId === identityId)?.value ?? null,
              note: null,
              campaign: record.campaign.name,
            },
            () => tasks.dialRecord(record, identityId),
          ),
        );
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
