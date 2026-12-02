/**
 * #1095: Customer channels — the list of every channel, the type picker, the Agent chat cap, and the page of one channel
 *
 * - `ADMIN` adds and edits; `SUPERVISOR` sees the same pages read-only (every API answers with `canEdit`)
 * - which types exist comes from the server: a type whose list answers 404 is off in this deployment and is not shown
 * - opening and closing a channel is a history entry (`pushState`), like the Journey pages
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  Cell,
  Column,
  Dialog,
  DialogTrigger,
  Row,
  StatusChip,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import type { ChatSettings, ChatSettingsApi } from './api.js';
import { ChannelIcon } from './channel-icon.js';
import { ChannelApiError } from './http.js';
import { CAPACITY_RANGE, capacityValue, sortChannels } from './model.js';
import type { ChannelSummary, ChannelTypeDefinition } from './registry.js';
import {
  CUSTOMER_CHANNELS_VIEW,
  readRoute,
  routeUrl,
  sameRoute,
  type ChannelRoute,
} from './route.js';
import './customer-channels.css';

type Translate = (key: string, options?: Record<string, unknown>) => string;

type TypeResult =
  | { state: 'ok'; canEdit: boolean; channels: ChannelSummary[] }
  | { state: 'off' }
  | { state: 'failed'; status: number };

type Listing = { phase: 'loading' } | { phase: 'ready'; results: Map<string, TypeResult> };

export function CustomerChannelsPage({
  types,
  chatSettings,
  onSignIn,
}: {
  types: readonly ChannelTypeDefinition[];
  chatSettings: ChatSettingsApi;
  onSignIn?: () => void;
}) {
  const slugs = useMemo(() => types.map((type) => type.slug as string), [types]);
  const ready = useShellTokens();
  const [route, setRoute] = useState<ChannelRoute>(() =>
    readRoute(new URL(window.location.href), slugs),
  );
  // a new key remounts the page of a channel; saving a new channel changes the route but keeps the page
  const [mountKey, setMountKey] = useState(0);
  const opened = useRef<string | undefined>(undefined);

  useEffect(() => {
    // a bookmark of the old Web Chat / LINE pages, or a type this build does not know, lands on the list
    const current = new URL(window.location.href);
    const wanted = routeUrl(current, route);
    if (wanted.href !== current.href) window.history.replaceState(null, '', wanted);
    const restore = () => {
      setRoute(readRoute(new URL(window.location.href), slugs));
      setMountKey((key) => key + 1);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
    // the route is read once; later changes go through `go`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const go = useCallback((next: ChannelRoute, replace = false) => {
    const url = routeUrl(new URL(window.location.href), next);
    if (url.href !== window.location.href)
      window.history[replace ? 'replaceState' : 'pushState'](null, '', url);
    setRoute((current) => (sameRoute(current, next) ? current : next));
    setMountKey((key) => key + 1);
  }, []);

  if (!ready) return null;
  if (route.kind !== 'list') {
    const type = types.find((candidate) => candidate.slug === route.type);
    if (!type) return null;
    const { Detail } = type;
    return (
      <Detail
        key={`${mountKey}`}
        id={route.kind === 'detail' ? route.id : null}
        onSaved={(id) => {
          // Back from the saved channel returns to the list, not to the create form
          window.history.replaceState(
            null,
            '',
            routeUrl(new URL(window.location.href), { kind: 'detail', type: type.slug, id }),
          );
          opened.current = `${type.slug}:${id}`;
          setRoute({ kind: 'detail', type: type.slug, id });
        }}
        onBack={() => go({ kind: 'list' })}
        onNotAllowed={() => go({ kind: 'list' }, true)}
      />
    );
  }
  return (
    <ChannelList
      key={`list-${mountKey}`}
      types={types}
      chatSettings={chatSettings}
      onSignIn={onSignIn}
      focusRow={opened.current}
      onOpen={(type, id) => {
        opened.current = `${type}:${id}`;
        go({ kind: 'detail', type, id });
      }}
      onNew={(type) => go({ kind: 'new', type })}
    />
  );
}

function ChannelList({
  types,
  chatSettings,
  onSignIn,
  focusRow,
  onOpen,
  onNew,
}: {
  types: readonly ChannelTypeDefinition[];
  chatSettings: ChatSettingsApi;
  onSignIn?: () => void;
  /** `type:id` of the channel the Admin just came back from */
  focusRow?: string;
  onOpen(type: string, id: string): void;
  onNew(type: string): void;
}) {
  const { t: translate } = useTranslation('customerChannels');
  const t = translate as unknown as Translate;
  const { locale } = useLocale();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [listing, setListing] = useState<Listing>({ phase: 'loading' });

  const load = useCallback(async () => {
    setListing({ phase: 'loading' });
    const settled = await Promise.allSettled(types.map((type) => type.list()));
    const results = new Map<string, TypeResult>();
    settled.forEach((outcome, index) => {
      const slug = types[index]!.slug;
      if (outcome.status === 'fulfilled')
        results.set(slug, outcome.value ? { state: 'ok', ...outcome.value } : { state: 'off' });
      else
        results.set(slug, {
          state: 'failed',
          status: outcome.reason instanceof ChannelApiError ? outcome.reason.status : 500,
        });
    });
    setListing({ phase: 'ready', results });
  }, [types]);
  useEffect(() => {
    void load();
  }, [load]);

  const results = listing.phase === 'ready' ? listing.results : undefined;
  const view = useMemo(() => {
    if (!results) return undefined;
    const all = types.map((type) => ({ type, result: results.get(type.slug)! }));
    const on = all.filter((entry) => entry.result.state !== 'off');
    const ok = all.filter(
      (
        entry,
      ): entry is { type: ChannelTypeDefinition; result: Extract<TypeResult, { state: 'ok' }> } =>
        entry.result.state === 'ok',
    );
    const failed = all.filter(
      (
        entry,
      ): entry is {
        type: ChannelTypeDefinition;
        result: Extract<TypeResult, { state: 'failed' }>;
      } => entry.result.state === 'failed',
    );
    const rows = sortChannels(
      ok.flatMap((entry) => entry.result.channels),
      types.map((type) => type.slug),
      locale,
    );
    return {
      on,
      ok,
      failed,
      rows,
      canEdit: ok.some((entry) => entry.result.canEdit),
      // the types the picker can offer: every type the server did not switch off
      pickable: ok.map((entry) => entry.type),
    };
  }, [results, types, locale]);

  const shown = !!view;
  useEffect(() => {
    if (!shown) return;
    // the table draws its rows a frame after the list, so the row is looked for a few times before the heading takes focus
    let frames = 0;
    let frame = 0;
    const focus = () => {
      const row = focusRow
        ? document.querySelector<HTMLElement>(`[data-channel="${CSS.escape(focusRow)}"]`)
        : null;
      if (row) row.focus();
      else if (focusRow && frames++ < 10) frame = requestAnimationFrame(focus);
      else heading.current?.focus();
    };
    focus();
    return () => cancelAnimationFrame(frame);
    // runs once when the list first shows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  const title = (
    <h1 id={headingId} ref={heading} tabIndex={-1} className="cc__title">
      {t('title')}
    </h1>
  );

  if (!view) {
    // the heading and the capacity card are drawn at once; only the rows wait, inside the card they will fill
    return (
      <main className="cc" aria-labelledby={headingId} aria-busy="true">
        <header className="cc__header">
          <div>
            {title}
            <p className="cc__lead">{t('description')}</p>
          </div>
        </header>
        <section className="cc__card" aria-label={t('loading')}>
          <p role="status" className="cc__sr">
            {t('loading')}
          </p>
          <div className="cc__skeleton" aria-hidden="true">
            <span className="cc__skeleton-line" />
            <span className="cc__skeleton-row" />
            <span className="cc__skeleton-row" />
            <span className="cc__skeleton-row" />
          </div>
        </section>
        <CapacityCard key="capacity" api={chatSettings} />
      </main>
    );
  }

  const unauthorized = view.failed.some((entry) => entry.result.status === 401);
  const retry = (
    <Button size="sm" onPress={() => void load()}>
      {t('retryLoad')}
    </Button>
  );

  if (view.on.length === 0) {
    return (
      <main className="cc" aria-labelledby={headingId}>
        {title}
        <section className="cc__card cc__card--notice" role="status">
          <h2>{t('noneEnabled.title')}</h2>
          <p>{t('noneEnabled.body')}</p>
        </section>
      </main>
    );
  }
  if (view.ok.length === 0) {
    const forbidden = view.failed.every((entry) => entry.result.status === 403);
    if (forbidden) {
      return (
        <main className="cc" aria-labelledby={headingId}>
          {title}
          <section className="cc__card cc__card--notice" role="status">
            <h2>{t('forbidden.title')}</h2>
            <p>{t('forbidden.body')}</p>
          </section>
        </main>
      );
    }
    return (
      <main className="cc" aria-labelledby={headingId}>
        {title}
        <div className="cc__banner cc__banner--critical" role="alert">
          <p>{unauthorized ? t('unauthorized') : t('loadFailed')}</p>
          {unauthorized && onSignIn ? (
            <Button size="sm" onPress={onSignIn}>
              {t('signIn')}
            </Button>
          ) : null}
          {retry}
        </div>
      </main>
    );
  }

  const { canEdit, rows, pickable } = view;
  const add = canEdit ? (
    pickable.length >= 2 ? (
      <DialogTrigger>
        <Button variant="primary">{t('add')}</Button>
        <Dialog
          title={t('picker.title')}
          footer={(close) => <Button onPress={close}>{t('picker.cancel')}</Button>}
        >
          {(close) => (
            <>
              <p className="cc__sub">{t('picker.sub')}</p>
              <ul className="cc-picker">
                {pickable.map((type, index) => (
                  <li key={type.slug}>
                    <Button
                      className="cc-picker__option"
                      autoFocus={index === 0}
                      onPress={() => {
                        close();
                        onNew(type.slug);
                      }}
                    >
                      <ChannelIcon identity={type.identityToken} markKey={type.markKey} size={32} />
                      <span className="cc-picker__copy">
                        <span>{t(type.labelKey)}</span>
                        <span>{t(type.descriptionKey)}</span>
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Dialog>
      </DialogTrigger>
    ) : pickable.length === 1 ? (
      <Button variant="primary" onPress={() => onNew(pickable[0]!.slug)}>
        {t('add')}
      </Button>
    ) : null
  ) : null;
  const empty = rows.length === 0 && view.failed.length === 0;

  return (
    <main className="cc" aria-labelledby={headingId}>
      <header className="cc__header">
        <div>
          {title}
          <p className="cc__lead">{t('description')}</p>
        </div>
        {empty ? null : add}
      </header>

      {!canEdit ? (
        <p className="cc__banner" role="status">
          {t('readOnly')}
        </p>
      ) : null}
      {view.failed.map((entry) => (
        <div key={entry.type.slug} className="cc__banner cc__banner--attention" role="alert">
          <p>
            {entry.result.status === 401
              ? t('unauthorized')
              : t('partial', { type: t(entry.type.labelKey) })}
          </p>
          {entry.result.status === 401 && onSignIn ? (
            <Button size="sm" onPress={onSignIn}>
              {t('signIn')}
            </Button>
          ) : null}
          {retry}
        </div>
      ))}

      {empty ? (
        <section className="cc__card cc__card--empty" role="status">
          <h2>{t('empty.title')}</h2>
          <p>{t('empty.body')}</p>
          {canEdit ? add : <p>{t('empty.supervisor')}</p>}
        </section>
      ) : rows.length > 0 ? (
        <section className="cc__card" aria-labelledby={`${headingId}-table`}>
          <h2 id={`${headingId}-table`} className="cc__count">
            {t('count', { count: rows.length })}
          </h2>
          <div className="cc__table-wrap">
            <Table
              aria-labelledby={`${headingId}-table`}
              onRowAction={(key) => {
                const row = rows.find((candidate) => `${candidate.type}:${candidate.id}` === key);
                if (row) onOpen(row.type, row.id);
              }}
            >
              <TableHeader>
                <Column isRowHeader className="cc__col cc__col--name">
                  {t('columns.name')}
                </Column>
                <Column className="cc__col cc__col--type">{t('columns.type')}</Column>
                <Column className="cc__col cc__col--status">{t('columns.status')}</Column>
                <Column className="cc__col cc__col--queue">{t('columns.queue')}</Column>
                <Column className="cc__col cc__col--target">{t('columns.target')}</Column>
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const type = types.find((candidate) => candidate.slug === row.type)!;
                  const queue = row.queueName ?? t('noQueue');
                  const target = t(row.target.key, row.target.values);
                  // "no domains yet" and "not connected" are empty states, drawn like "no queue yet"
                  const placeholder =
                    row.target.key === 'target.noOrigin' ||
                    row.target.key === 'target.notConnected';
                  return (
                    <Row key={`${row.type}:${row.id}`} id={`${row.type}:${row.id}`}>
                      <Cell>
                        <span className="cc__name">
                          <ChannelIcon
                            identity={type.identityToken}
                            markKey={type.markKey}
                            size={24}
                            source={{
                              hasIcon: row.hasIcon,
                              version: row.iconUpdatedAt,
                              load: () => type.icon(row.id, row.iconUpdatedAt),
                            }}
                          />
                          <button
                            type="button"
                            className="cc__link"
                            data-channel={`${row.type}:${row.id}`}
                            title={row.displayName}
                            onClick={() => onOpen(row.type, row.id)}
                          >
                            {row.displayName}
                          </button>
                        </span>
                      </Cell>
                      <Cell>{t(type.labelKey)}</Cell>
                      <Cell>
                        <StatusChip status={row.enabled ? 'success' : 'neutral'}>
                          {t(row.enabled ? 'status.enabled' : 'status.disabled')}
                        </StatusChip>
                      </Cell>
                      <Cell>
                        <span
                          className={row.queueName ? 'cc__cut' : 'cc__cut cc__muted'}
                          title={queue}
                        >
                          {queue}
                        </span>
                      </Cell>
                      <Cell>
                        <span
                          className={placeholder ? 'cc__cut cc__muted' : 'cc__cut'}
                          title={target}
                        >
                          {target}
                        </span>
                      </Cell>
                    </Row>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </section>
      ) : null}

      <CapacityCard key="capacity" api={chatSettings} />
    </main>
  );
}

/** the Agent chat cap: one number for every chat channel, with its own load and save */
function CapacityCard({ api }: { api: ChatSettingsApi }) {
  const { t: translate } = useTranslation('customerChannels');
  const t = translate as unknown as Translate;
  const headingId = useId();
  type State =
    | { phase: 'loading' }
    | { phase: 'ready'; data: ChatSettings }
    | { phase: 'hidden' }
    | { phase: 'failed' };
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [value, setValue] = useState('');
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    try {
      const data = await api.get();
      setState({ phase: 'ready', data });
      setValue(String(data.settings.maxChatsPerAgent));
    } catch (failure) {
      const status = failure instanceof ChannelApiError ? failure.status : 500;
      // 404: no chat channel is on here; 403: this role cannot read it
      setState(status === 404 || status === 403 ? { phase: 'hidden' } : { phase: 'failed' });
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);

  if (state.phase === 'hidden') return null;
  if (state.phase === 'loading')
    return (
      <section className="cc__card cc-capacity" aria-hidden="true">
        <span className="cc__skeleton-line" />
        <span className="cc__skeleton-row" />
      </section>
    );
  if (state.phase === 'failed')
    return (
      <section className="cc__card cc-capacity" aria-labelledby={headingId}>
        <h2 id={headingId}>{t('capacity.title')}</h2>
        <div className="cc__banner cc__banner--critical" role="alert">
          <p>{t('capacity.loadFailed')}</p>
          <Button size="sm" onPress={() => void load()}>
            {t('retryLoad')}
          </Button>
        </div>
      </section>
    );

  const { data } = state;
  const changed = value.trim() !== String(data.settings.maxChatsPerAgent);
  const save = async () => {
    const parsed = capacityValue(value);
    if (parsed === undefined) {
      setError(t('capacity.range'));
      return;
    }
    setError(undefined);
    setPending(true);
    try {
      const saved = await api.save({
        expectedRevision: data.settings.revision,
        maxChatsPerAgent: parsed,
      });
      setState({ phase: 'ready', data: saved });
      setValue(String(saved.settings.maxChatsPerAgent));
      toastQueue.add({ title: t('capacity.saved'), tone: 'success' }, { timeout: 4000 });
    } catch (failure) {
      if (failure instanceof ChannelApiError && failure.code === 'REVISION_CONFLICT') {
        setError(t('capacity.conflict'));
        try {
          setState({ phase: 'ready', data: await api.get() });
        } catch {
          // the message already asks the Admin to try again
        }
      } else if (failure instanceof ChannelApiError && failure.code === 'VALIDATION_FAILED') {
        setError(t('capacity.range'));
      } else setError(t('capacity.failed'));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="cc__card cc-capacity" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('capacity.title')}</h2>
      <p className="cc__sub">{t('capacity.sub')}</p>
      <form
        className="cc-capacity__form"
        onSubmit={(event) => {
          event.preventDefault();
          if (data.canEdit && changed) void save();
        }}
      >
        <div className="cc-capacity__field">
          <TextField
            type="number"
            inputMode="numeric"
            label={t('capacity.label')}
            value={value}
            onChange={(next) => {
              setValue(next);
              setError(undefined);
            }}
            isDisabled={!data.canEdit || pending}
            isInvalid={!!error}
            errorMessage={error}
            description={t('capacity.hint', CAPACITY_RANGE)}
          />
        </div>
        {data.canEdit ? (
          <Button type="submit" isDisabled={pending || !changed}>
            {t('capacity.save')}
          </Button>
        ) : null}
      </form>
    </section>
  );
}

export { CUSTOMER_CHANNELS_VIEW };
