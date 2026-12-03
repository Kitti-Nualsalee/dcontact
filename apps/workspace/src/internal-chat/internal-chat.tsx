import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useFormatters, useTranslation } from '@d-contact/i18n/react';
import { Button, SearchField } from '@d-contact/ui-react';
import './internal-chat.css';

type Person = { id: string; displayName: string; team?: string | null };
type Message = { id: string; senderId: string; body: string; createdAt: string };
type Thread = { actorId: string; messages: Message[]; before: string | null };
type Draft = {
  text: string;
  pending?: { id: string; body: string };
  sending?: boolean;
  error?: boolean;
};
const EMPTY_DRAFT: Draft = { text: '' };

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
          setPeople([]);
          setPeer(undefined);
          setDrafts({});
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
            <h2>{t('internalChat.recent')}</h2>
            {recent.length === 0 && <p>{t('internalChat.empty')}</p>}
            <People people={recent} selected={peer?.id} onSelect={setPeer} />
            <h2>{t('internalChat.people')}</h2>
            <SearchField
              label={t('internalChat.search')}
              value={query}
              onChange={(value) => setQuery(value.slice(0, 100))}
            />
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
              draft={drafts[peer.id] ?? EMPTY_DRAFT}
              onDraftChange={(draft) => updateDraft(peer.id, draft)}
            />
          ) : (
            <p>{t('internalChat.choose')}</p>
          )}
        </div>
      )}
    </section>
  );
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
  draft,
  onDraftChange,
}: {
  peer: Person;
  baseUrl: string;
  accessToken: () => string | undefined;
  active: boolean;
  draft: Draft;
  onDraftChange: (draft: Draft) => void;
}) {
  const { t } = useTranslation('workspace');
  const [thread, setThread] = useState<Thread>();
  const format = useFormatters();
  const history = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const stayAtLatest = useRef(true);
  const prependHeight = useRef<number | undefined>(undefined);
  const [paging, setPaging] = useState(false);
  const [status, setStatus] = useState<'ready' | 'loading' | 'error' | 'denied'>('loading');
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
    if (draft.sending || !body || status === 'denied') return;
    const next = draft.pending?.body === body ? draft.pending : { id: crypto.randomUUID(), body };
    composer.current?.focus({ preventScroll: true });
    onDraftChange({ ...draft, pending: next, sending: true, error: false });
    try {
      await request<Message>(baseUrl, accessToken, path, undefined, next);
      onDraftChange(EMPTY_DRAFT);
      stayAtLatest.current = true;
      setRevision((value) => value + 1);
    } catch {
      onDraftChange({ ...draft, pending: next, sending: false, error: true });
    }
  }

  const messages = thread?.messages;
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
                  <li key={`${message.senderId}:${message.id}`}>
                    <strong>
                      {message.senderId === thread?.actorId
                        ? t('internalChat.you')
                        : peer.displayName}
                    </strong>
                    <time dateTime={message.createdAt}>{format.dateTime(message.createdAt)}</time>
                    <p>{message.body}</p>
                  </li>
                ))}
              </ol>
            </div>
          )}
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
                  onDraftChange({ text: event.target.value, pending: draft.pending })
                }
              />
            </label>
            <Button type="submit" isDisabled={draft.sending || !draft.text.trim()}>
              {t('internalChat.send')}
            </Button>
            {draft.error && <p role="status">{t('internalChat.sendError')}</p>}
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
