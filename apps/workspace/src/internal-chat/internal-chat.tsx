import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useFormatters, useTranslation } from '@d-contact/i18n/react';
import { Button, SearchField } from '@d-contact/ui-react';
import './internal-chat.css';

type Person = {
  id: string;
  displayName: string;
  team?: string | null;
  isTeam?: boolean;
  unread?: number;
};
type Attachment = {
  id: string;
  fileName: string;
  sizeBytes: number;
  state: 'PENDING_SCAN' | 'READY' | 'REJECTED';
};
type DraftFile = { file: File; attachment?: Attachment };
const FILE_LIMIT = 20_000_000;

type Message = {
  id: string;
  senderId: string;
  senderName?: string;
  body: string;
  createdAt: string;
  attachments?: Attachment[];
};
type Thread = { actorId: string; messages: Message[]; before: string | null };
type Draft = {
  text: string;
  pending?: { id: string; body: string; attachments: string[] };
  files?: DraftFile[];
  sending?: boolean;
  error?: boolean;
};
const EMPTY_DRAFT: Draft = { text: '' };

export function InternalChat({
  baseUrl,
  accessToken,
  active,
  liveUpdates,
  attachmentsEnabled,
}: {
  baseUrl: string;
  accessToken: () => string | undefined;
  active: boolean;
  liveUpdates: EventTarget;
  attachmentsEnabled: boolean;
}) {
  const { t } = useTranslation('workspace');
  const [people, setPeople] = useState<Person[]>([]);
  const [teams, setTeams] = useState<Person[]>([]);
  const [teamsError, setTeamsError] = useState(false);
  const [recent, setRecent] = useState<Person[]>([]);
  const [query, setQuery] = useState('');
  const [peer, setPeer] = useState<Person>();
  const [inboxStatus, setInboxStatus] = useState<'loading' | 'ready' | 'error' | 'denied'>(
    'loading',
  );
  const [searchError, setSearchError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (active) heading.current?.focus({ preventScroll: true });
  }, [active]);
  function updateDraft(peerId: string, draft: Draft) {
    setDrafts((current) => ({ ...current, [peerId]: draft }));
  }

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await request<Person[]>(
          baseUrl,
          accessToken,
          'conversations',
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setRecent(next);
        setInboxStatus('ready');
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isDenied(error)) {
          setRecent([]);
          setTeams([]);
          setPeople([]);
          setPeer(undefined);
          setDrafts({});
          setInboxStatus('denied');
        } else {
          setInboxStatus('error');
        }
      }
    };
    return pollChat(load, controller, liveUpdates);
  }, [baseUrl, accessToken, retry, active, liveUpdates]);

  const canListTeams = active && (inboxStatus === 'ready' || inboxStatus === 'error');
  useEffect(() => {
    if (!canListTeams) return;
    const controller = new AbortController();
    return pollChat(
      async () => {
        try {
          const rooms = await request<Person[]>(baseUrl, accessToken, 'teams', controller.signal);
          if (controller.signal.aborted) return;
          setTeams(rooms.map((room) => ({ ...room, isTeam: true })));
          setTeamsError(false);
          setPeer((current) =>
            current?.isTeam && !rooms.some((room) => room.id === current.id) ? undefined : current,
          );
        } catch (error) {
          if (controller.signal.aborted) return;
          setTeamsError(true);
          if (isDenied(error)) {
            setTeams([]);
            setPeer((current) => (current?.isTeam ? undefined : current));
          }
        }
      },
      controller,
      liveUpdates,
    );
  }, [baseUrl, accessToken, retry, canListTeams, liveUpdates]);

  useEffect(() => {
    if (inboxStatus !== 'ready' && inboxStatus !== 'error') return;
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const next = await request<Person[]>(
          baseUrl,
          accessToken,
          'people/search',
          controller.signal,
          { query },
        );
        if (controller.signal.aborted) return;
        setPeople(next);
        setSearchError(false);
      } catch {
        if (!controller.signal.aborted) {
          setPeople([]);
          setSearchError(true);
        }
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [baseUrl, accessToken, query, inboxStatus, retry, active]);

  return (
    <section className="internal-chat" aria-labelledby="internal-chat-title">
      <h1 id="internal-chat-title" ref={heading} tabIndex={-1}>
        {t('internalChat.title')}
      </h1>
      {inboxStatus === 'loading' && (
        <div className="internal-chat-layout">
          <LoadingChat label={t('internalChat.loading')} />
          <LoadingChat />
        </div>
      )}
      {inboxStatus === 'denied' && <p role="status">{t('internalChat.denied')}</p>}
      {(inboxStatus === 'ready' || inboxStatus === 'error') && (
        <div className="internal-chat-layout">
          <aside>
            {(inboxStatus === 'error' || searchError) && (
              <div role="status">
                <p>{t('internalChat.loadError')}</p>
                <Button onPress={() => setRetry(retry + 1)}>{t('internalChat.retry')}</Button>
              </div>
            )}
            {teamsError && (
              <div role="status">
                <p>{t('internalChat.teamsError')}</p>
                <Button onPress={() => setRetry(retry + 1)}>{t('internalChat.retry')}</Button>
              </div>
            )}
            {teams.length > 0 && (
              <>
                <h2>{t('internalChat.teams')}</h2>
                <People
                  people={teams}
                  selected={peer ? chatKey(peer) : undefined}
                  onSelect={setPeer}
                />
              </>
            )}
            <h2>{t('internalChat.recent')}</h2>
            {recent.length === 0 && <p>{t('internalChat.empty')}</p>}
            <People
              people={recent}
              selected={peer ? chatKey(peer) : undefined}
              onSelect={setPeer}
            />
            <h2>{t('internalChat.people')}</h2>
            <SearchField
              label={t('internalChat.search')}
              value={query}
              onChange={(value) => setQuery(value.slice(0, 100))}
            />
            {query.trim() && !people.length && !searchError && <p>{t('internalChat.noPeople')}</p>}
            <People
              people={people}
              selected={peer ? chatKey(peer) : undefined}
              onSelect={setPeer}
            />
          </aside>
          {peer ? (
            <Conversation
              key={chatKey(peer)}
              peer={peer}
              baseUrl={baseUrl}
              accessToken={accessToken}
              active={active}
              liveUpdates={liveUpdates}
              attachmentsEnabled={attachmentsEnabled}
              draft={drafts[chatKey(peer)] ?? EMPTY_DRAFT}
              onDraftChange={(draft) => updateDraft(chatKey(peer), draft)}
            />
          ) : (
            <p>{t('internalChat.choose')}</p>
          )}
        </div>
      )}
    </section>
  );
}

function chatKey(person: Person) {
  return `${person.isTeam ? 'team' : 'direct'}:${person.id}`;
}

function LoadingChat({ label }: { label?: string }) {
  return (
    <div
      className="internal-chat-skeleton"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {[0, 1, 2, 3].map((row) => (
        <span key={row} aria-hidden="true" />
      ))}
    </div>
  );
}

function People({
  people,
  selected,
  onSelect,
}: {
  people: Person[];
  selected?: string;
  onSelect: (person: Person) => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <ul className="internal-chat-people">
      {people.map((person) => (
        <li key={person.id}>
          <button
            type="button"
            aria-pressed={chatKey(person) === selected}
            onClick={() => onSelect(person)}
          >
            <strong>{person.displayName}</strong>
            {Boolean(person.unread) && (
              <span className="internal-chat-unread">
                {t('internalChat.unread', { count: person.unread })}
              </span>
            )}
            {person.team && <span>{person.team}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Conversation({
  peer,
  baseUrl,
  accessToken,
  active,
  liveUpdates,
  attachmentsEnabled,
  draft,
  onDraftChange,
}: {
  peer: Person;
  baseUrl: string;
  accessToken: () => string | undefined;
  active: boolean;
  liveUpdates: EventTarget;
  attachmentsEnabled: boolean;
  draft: Draft;
  onDraftChange: (draft: Draft) => void;
}) {
  const { t } = useTranslation('workspace');
  const [thread, setThread] = useState<Thread>();
  const format = useFormatters();
  const history = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const stayAtLatest = useRef(true);
  const prependHeight = useRef<number | undefined>(undefined);
  const [paging, setPaging] = useState(false);
  const [status, setStatus] = useState<'ready' | 'loading' | 'error' | 'denied'>('loading');
  const [historyError, setHistoryError] = useState(false);
  const [revision, setRevision] = useState(0);
  const path = `${peer.isTeam ? 'teams' : 'conversations'}/${peer.id}`;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await request<Thread>(baseUrl, accessToken, path, controller.signal);
        if (controller.signal.aborted) return;
        setThread((current) => appendLatest(current, next));
        setStatus('ready');
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isDenied(error) || (error instanceof Response && error.status === 404)) {
          setThread(undefined);
          setStatus('denied');
        } else {
          setStatus('error');
        }
      }
    };
    return pollChat(load, controller, liveUpdates);
  }, [baseUrl, accessToken, path, revision, active, liveUpdates]);

  async function loadOlder() {
    const before = thread?.before;
    if (!before || paging) return;
    setPaging(true);
    setHistoryError(false);
    try {
      const olderPage = await request<Thread>(
        baseUrl,
        accessToken,
        `${path}?before=${encodeURIComponent(before)}`,
      );
      prependHeight.current = history.current?.scrollHeight;
      setThread((current) =>
        current?.before === before
          ? {
              ...current,
              before: olderPage.before,
              messages: [...olderPage.messages, ...current.messages],
            }
          : current,
      );
    } catch {
      setHistoryError(true);
    } finally {
      setPaging(false);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const body = draft.text.trim();
    const files = (draft.files ?? []).map((entry) => ({ ...entry }));
    if (
      draft.sending ||
      (!attachmentsEnabled && files.length) ||
      (!body && !files.length) ||
      status === 'denied'
    )
      return;
    let pending = draft.pending;
    composer.current?.focus({ preventScroll: true });
    onDraftChange({ ...draft, sending: true, error: false });
    try {
      for (const entry of files) {
        if (entry.attachment) continue;
        entry.attachment = await uploadAttachment(baseUrl, accessToken, peer, entry.file);
        onDraftChange({ ...draft, files: [...files], sending: true, error: false });
      }
      const attachments = files.map((entry) => entry.attachment!.id);
      if (pending?.body !== body || pending.attachments.join(',') !== attachments.join(','))
        pending = { id: crypto.randomUUID(), body, attachments };
      await request<Message>(baseUrl, accessToken, path, undefined, pending);
      onDraftChange(EMPTY_DRAFT);
      stayAtLatest.current = true;
      setRevision((value) => value + 1);
    } catch {
      onDraftChange({ ...draft, files, pending, sending: false, error: true });
    }
  }

  function selectFiles(selected: FileList | null) {
    if (!selected) return;
    const files = [...(draft.files ?? []), ...Array.from(selected, (file) => ({ file }))];
    setFileError(
      files.length > 5 || files.some(({ file }) => !file.size || file.size > FILE_LIMIT),
    );
    if (files.length <= 5 && files.every(({ file }) => file.size > 0 && file.size <= FILE_LIMIT))
      onDraftChange({ ...draft, files });
    if (picker.current) picker.current.value = '';
  }

  async function download(file: Attachment) {
    setDownloadError(false);
    try {
      const { url } = await request<{ url: string }>(
        baseUrl,
        accessToken,
        `attachments/${file.id}/grant`,
      );
      const token = accessToken();
      if (!token) throw new Error('Session required');
      const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) throw response;
      const object = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = object;
      link.download = file.fileName;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(object), 1_000);
    } catch {
      setDownloadError(true);
    }
  }

  const messages = thread?.messages;
  useReadReceipts(active, history, thread, baseUrl, accessToken, path);
  useLayoutEffect(() => {
    const pane = history.current;
    if (!active || !pane || !messages) return;
    if (prependHeight.current !== undefined) {
      pane.scrollTop += pane.scrollHeight - prependHeight.current;
      prependHeight.current = undefined;
    } else if (stayAtLatest.current) {
      pane.scrollTop = pane.scrollHeight;
    }
  }, [active, messages, status]);

  return (
    <section className="internal-chat-thread" aria-label={peer.displayName}>
      <h2>{peer.displayName}</h2>
      {status === 'loading' && <LoadingChat label={t('internalChat.loading')} />}
      {status === 'denied' && <p role="status">{t('internalChat.denied')}</p>}
      {status === 'error' && (
        <div role="status">
          <p>{t('internalChat.loadError')}</p>
          <Button onPress={() => setRevision(revision + 1)}>{t('internalChat.retry')}</Button>
        </div>
      )}
      {status !== 'denied' && (
        <>
          {thread?.before && (
            <Button isDisabled={paging} onPress={() => void loadOlder()}>
              {t('internalChat.older')}
            </Button>
          )}
          {historyError && <p role="status">{t('internalChat.loadError')}</p>}
          {status !== 'loading' && (
            <div
              className="internal-chat-messages"
              ref={history}
              role="region"
              tabIndex={0}
              aria-label={t('internalChat.history')}
              onScroll={(event) => {
                const pane = event.currentTarget;
                stayAtLatest.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 4;
              }}
            >
              {status === 'ready' && !messages?.length && <p>{t('internalChat.empty')}</p>}
              <ol aria-live="polite">
                {messages?.map((message) => (
                  <li
                    key={`${message.senderId}:${message.id}`}
                    data-message-key={`${message.senderId}:${message.id}`}
                  >
                    <strong>
                      {message.senderId === thread?.actorId
                        ? t('internalChat.you')
                        : (message.senderName ?? peer.displayName)}
                    </strong>
                    <time dateTime={message.createdAt}>{format.dateTime(message.createdAt)}</time>
                    {message.body && <p>{message.body}</p>}
                    {message.attachments?.map((file) => (
                      <div className="internal-chat-file" key={file.id}>
                        <span>{file.fileName}</span>
                        {file.state === 'READY' ? (
                          <Button
                            size="sm"
                            onPress={() => void download(file)}
                            aria-label={t('internalChat.downloadFile', { name: file.fileName })}
                          >
                            {t('internalChat.download')}
                          </Button>
                        ) : (
                          <span>
                            {t(
                              file.state === 'PENDING_SCAN'
                                ? 'internalChat.scanning'
                                : 'internalChat.fileRejected',
                            )}
                          </span>
                        )}
                      </div>
                    ))}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {downloadError && <p role="status">{t('internalChat.downloadError')}</p>}
          <form onSubmit={(event) => void send(event)}>
            <label>
              {t('internalChat.message')}
              <textarea
                ref={composer}
                value={draft.text}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing)
                    return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
                maxLength={4000}
                readOnly={draft.sending}
                onChange={(event) =>
                  onDraftChange({ ...draft, text: event.target.value, error: false })
                }
              />
            </label>
            {(attachmentsEnabled || Boolean(draft.files?.length)) && (
              <div className="internal-chat-file-picker">
                <input
                  ref={picker}
                  type="file"
                  multiple
                  hidden
                  accept=".pdf,.txt,.csv,.docx,.xlsx,.pptx,.jpg,.jpeg,.png,.webp,.heic"
                  onChange={(event) => selectFiles(event.currentTarget.files)}
                />
                <Button
                  size="sm"
                  isDisabled={draft.sending || !attachmentsEnabled}
                  onPress={() => picker.current?.click()}
                >
                  {t('internalChat.attach')}
                </Button>
                {draft.files?.map(({ file }, index) => (
                  <span className="internal-chat-file" key={index}>
                    <span>{file.name}</span>
                    <Button
                      size="sm"
                      isDisabled={draft.sending}
                      onPress={() => {
                        setFileError(false);
                        onDraftChange({
                          ...draft,
                          files: draft.files?.filter((_, position) => index !== position),
                        });
                      }}
                      aria-label={t('internalChat.removeFile', { name: file.name })}
                    >
                      {t('internalChat.remove')}
                    </Button>
                  </span>
                ))}
                {fileError && <p role="status">{t('internalChat.fileLimit')}</p>}
                {draft.files?.length &&
                [draft.text, ...draft.files.map(({ file }) => file.name)].some((value) =>
                  /(?:^|\D)(?:\d[ -]?){12}\d(?:\D|$)/.test(value),
                ) ? (
                  <p role="status">{t('internalChat.sensitiveFile')}</p>
                ) : null}
              </div>
            )}
            <Button
              type="submit"
              isDisabled={
                draft.sending ||
                (!attachmentsEnabled && Boolean(draft.files?.length)) ||
                (!draft.text.trim() && !draft.files?.length)
              }
            >
              {t('internalChat.send')}
            </Button>
            {draft.error && <p role="status">{t('internalChat.sendError')}</p>}
          </form>
        </>
      )}
    </section>
  );
}

function useReadReceipts(
  active: boolean,
  history: { current: HTMLDivElement | null },
  thread: Thread | undefined,
  baseUrl: string,
  accessToken: () => string | undefined,
  path: string,
) {
  const delivered = useRef(new Set<string>());
  useEffect(() => {
    const pane = history.current;
    if (!active || !pane || !thread) return;
    const controller = new AbortController();
    const inView = new Set<string>();
    let timer: number | undefined;
    let sending = false;

    const schedule = () => {
      if (sending || timer !== undefined || document.hidden || !inView.size) return;
      timer = window.setTimeout(async () => {
        timer = undefined;
        if (document.hidden || !inView.size) return;
        const batch = [...inView].slice(0, 50);
        const messages = batch.map((key) => {
          const [senderId, id] = key.split(':');
          return { senderId, id };
        });
        sending = true;
        try {
          await request(baseUrl, accessToken, `${path}/read`, controller.signal, { messages });
          if (controller.signal.aborted) return;
          for (const key of batch) {
            delivered.current.add(key);
            inView.delete(key);
          }
        } catch {
          // Keep the selection eligible for retry after the next history refresh.
          return;
        } finally {
          sending = false;
        }
        schedule();
      }, 150);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.messageKey;
          if (!key || delivered.current.has(key)) continue;
          if (entry.isIntersecting) inView.add(key);
          else inView.delete(key);
        }
        schedule();
      },
      { root: pane },
    );
    for (const element of pane.querySelectorAll<HTMLElement>('[data-message-key]')) {
      if (!element.dataset.messageKey?.startsWith(`${thread.actorId}:`)) observer.observe(element);
    }
    document.addEventListener('visibilitychange', schedule);
    return () => {
      controller.abort();
      observer.disconnect();
      document.removeEventListener('visibilitychange', schedule);
      window.clearTimeout(timer);
    };
  }, [active, history, thread, baseUrl, accessToken, path]);
}

async function uploadAttachment(
  baseUrl: string,
  accessToken: () => string | undefined,
  peer: Person,
  file: File,
): Promise<Attachment> {
  const token = accessToken();
  if (!token) throw new Error('Session required');
  const kind = peer.isTeam ? 'team' : 'direct';
  const url = new URL(
    `/api/v1/internal-chat/attachments/${kind}/${peer.id}`,
    baseUrl || window.location.origin,
  );
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-chat-file-name': encodeURIComponent(file.name),
    },
    body: file,
  });
  if (!response.ok) throw response;
  return response.json() as Promise<Attachment>;
}

function isDenied(error: unknown) {
  return error instanceof Response && (error.status === 401 || error.status === 403);
}

async function request<T>(
  baseUrl: string,
  accessToken: () => string | undefined,
  path: string,
  signal?: AbortSignal,
  payload?: object,
): Promise<T> {
  const token = accessToken();
  if (!token) throw new Response(null, { status: 401 });
  const response = await fetch(
    new URL(`/api/v1/internal-chat/${path}`, baseUrl || window.location.origin),
    {
      method: payload ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal,
    },
  );
  if (!response.ok) throw response;
  return response.json() as Promise<T>;
}

function pollChat(load: () => Promise<void>, controller: AbortController, updates: EventTarget) {
  let timer: number | undefined;
  let loading = false;
  let queued = false;
  const tick = async () => {
    window.clearTimeout(timer);
    if (controller.signal.aborted) return;
    if (loading) {
      queued = true;
      return;
    }
    loading = true;
    try {
      await load();
    } finally {
      loading = false;
      if (!controller.signal.aborted) {
        timer = window.setTimeout(wake, queued ? 0 : 5000);
        queued = false;
      }
    }
  };
  const wake = () => void tick();
  updates.addEventListener('changed', wake);
  wake();
  return () => {
    controller.abort();
    updates.removeEventListener('changed', wake);
    window.clearTimeout(timer);
  };
}

function appendLatest(current: Thread | undefined, next: Thread): Thread {
  if (!current?.messages.length || !next.messages.length) return next;
  const keyOf = (message: Message) => `${message.senderId}:${message.id}`;
  const known = new Map(current.messages.map((message) => [keyOf(message), message]));
  if (!next.messages.some((message) => known.has(keyOf(message)))) return next;
  const newMessages = next.messages.filter((message) => !known.has(keyOf(message)));
  const sortKey = (message: Message) => `${message.createdAt}:${keyOf(message)}`;
  const refreshed = new Map(next.messages.map((message) => [keyOf(message), message]));
  const messages = [
    ...current.messages.map((message) => refreshed.get(keyOf(message)) ?? message),
    ...newMessages,
  ].sort((left, right) =>
    sortKey(left) < sortKey(right) ? -1 : sortKey(left) > sortKey(right) ? 1 : 0,
  );
  const before = keyOf(messages[0]!) === keyOf(current.messages[0]!) ? current.before : next.before;
  return { ...next, messages, before };
}
