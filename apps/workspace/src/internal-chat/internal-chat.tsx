import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import './internal-chat.css';

type Person = { id: string; displayName: string; team?: string | null };
type Message = { id: string; senderId: string; body: string; createdAt: string };
type Thread = { actorId: string; messages: Message[]; before: string | null };

export function InternalChat({
  baseUrl,
  accessToken,
  active,
}: {
  baseUrl: string;
  accessToken: () => string | undefined;
  active: boolean;
}) {
  const { t } = useTranslation('workspace');
  const [people, setPeople] = useState<Person[]>([]);
  const [recent, setRecent] = useState<Person[]>([]);
  const [query, setQuery] = useState('');
  const [peer, setPeer] = useState<Person>();
  const [inboxStatus, setInboxStatus] = useState<'loading' | 'ready' | 'error' | 'denied'>(
    'loading',
  );
  const [searchError, setSearchError] = useState(false);
  const [retry, setRetry] = useState(0);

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
          setPeople([]);
          setPeer(undefined);
          setInboxStatus('denied');
        } else {
          setInboxStatus('error');
        }
      }
    };
    return pollChat(load, controller);
  }, [baseUrl, accessToken, retry, active]);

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
      <h1 id="internal-chat-title">{t('internalChat.title')}</h1>
      {inboxStatus === 'loading' && <p role="status">{t('internalChat.loading')}</p>}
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
            <h2>{t('internalChat.recent')}</h2>
            {recent.length === 0 && <p>{t('internalChat.empty')}</p>}
            <People people={recent} selected={peer?.id} onSelect={setPeer} />
            <h2>{t('internalChat.people')}</h2>
            <label>
              {t('internalChat.search')}
              <input
                type="search"
                value={query}
                maxLength={100}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {query.trim() && !people.length && !searchError && <p>{t('internalChat.noPeople')}</p>}
            <People people={people} selected={peer?.id} onSelect={setPeer} />
          </aside>
          {peer ? (
            <Conversation
              key={peer.id}
              peer={peer}
              baseUrl={baseUrl}
              accessToken={accessToken}
              active={active}
            />
          ) : (
            <p>{t('internalChat.choose')}</p>
          )}
        </div>
      )}
    </section>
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
  return (
    <ul className="internal-chat-people">
      {people.map((person) => (
        <li key={person.id}>
          <button
            type="button"
            aria-pressed={person.id === selected}
            onClick={() => onSelect(person)}
          >
            <strong>{person.displayName}</strong>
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
}: {
  peer: Person;
  baseUrl: string;
  accessToken: () => string | undefined;
  active: boolean;
}) {
  const { t } = useTranslation('workspace');
  const [thread, setThread] = useState<Thread>();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<{ id: string; body: string }>();
  const [busy, setBusy] = useState(false);
  const [paging, setPaging] = useState(false);
  const [status, setStatus] = useState<'ready' | 'loading' | 'error' | 'denied'>('loading');
  const [sendError, setSendError] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [revision, setRevision] = useState(0);
  const path = `conversations/${peer.id}`;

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
    return pollChat(load, controller);
  }, [baseUrl, accessToken, path, revision, active]);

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
    const body = draft.trim();
    if (busy || !body || status === 'denied') return;
    const next = pending?.body === body ? pending : { id: crypto.randomUUID(), body };
    setPending(next);
    setBusy(true);
    setSendError(false);
    try {
      await request<Message>(baseUrl, accessToken, path, undefined, next);
      setDraft('');
      setPending(undefined);
      setRevision((value) => value + 1);
    } catch {
      setSendError(true);
    } finally {
      setBusy(false);
    }
  }

  const messages = thread?.messages ?? [];
  return (
    <section className="internal-chat-thread" aria-label={peer.displayName}>
      <h2>{peer.displayName}</h2>
      {status === 'loading' && <p role="status">{t('internalChat.loading')}</p>}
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
          {status === 'ready' && !messages.length && <p>{t('internalChat.empty')}</p>}
          <ol className="internal-chat-messages" aria-live="polite">
            {messages.map((message) => (
              <li key={`${message.senderId}:${message.id}`}>
                <strong>
                  {message.senderId === thread?.actorId ? t('internalChat.you') : peer.displayName}
                </strong>
                <time dateTime={message.createdAt}>
                  {new Date(message.createdAt).toLocaleString()}
                </time>
                <p>{message.body}</p>
              </li>
            ))}
          </ol>
          <form onSubmit={(event) => void send(event)}>
            <label>
              {t('internalChat.message')}
              <textarea
                value={draft}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing)
                    return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
                maxLength={4000}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <Button type="submit" isDisabled={busy || !draft.trim()}>
              {t('internalChat.send')}
            </Button>
            {sendError && <p role="status">{t('internalChat.sendError')}</p>}
          </form>
        </>
      )}
    </section>
  );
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

function pollChat(load: () => Promise<void>, controller: AbortController) {
  let timer: number | undefined;
  const tick = async () => {
    await load();
    if (!controller.signal.aborted) timer = window.setTimeout(() => void tick(), 5000);
  };
  void tick();
  return () => {
    controller.abort();
    window.clearTimeout(timer);
  };
}

function appendLatest(current: Thread | undefined, next: Thread): Thread {
  const last = current?.messages.at(-1);
  if (!current || !last) return next;
  const overlap = next.messages.findIndex(
    (message) => message.senderId === last.senderId && message.id === last.id,
  );
  if (overlap < 0) return next;
  return { ...current, messages: [...current.messages, ...next.messages.slice(overlap + 1)] };
}
