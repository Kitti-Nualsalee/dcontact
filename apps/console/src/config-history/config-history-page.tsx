/**
 * #1321 (AM6): Settings › Configuration history — who changed which setting, when and why.
 *
 * The API decides who may read it and which values may be shown; a field that comes without values is only named.
 */
import { useEffect, useRef, useState } from 'react';
import {
  Button,
  Cell,
  Column,
  Row,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
} from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import { useShellTokens } from '../shell/tokens.js';
import {
  ConfigHistoryApiError,
  HISTORY_MODULES,
  type ChangeValue,
  type ConfigHistoryApi,
  type HistoryChange,
  type HistoryFilter,
  type HistoryItem,
  type HistoryModule,
  type HistoryPage,
} from './api.js';
import { EXPORT_MAX_ROWS, collectForExport, dayWindow, toCsv } from './model.js';
import './config-history.css';

type Failure = 'SIGNED_OUT' | 'FORBIDDEN' | 'UNAVAILABLE' | 'UNKNOWN';
/** what the API sends at run time cannot be checked against the catalog type */
type LooseText = (key: string, options?: Record<string, unknown>) => string;

const ALL = 'all';
/** more than this in one row pushes the next change off the screen */
const SHOWN_CHANGES = 4;

function failureOf(error: unknown): Failure {
  if (!(error instanceof ConfigHistoryApiError)) return 'UNKNOWN';
  if (error.status === 401) return 'SIGNED_OUT';
  if (error.status === 403) return 'FORBIDDEN';
  // the route exists only where the deployment turned the feature on
  return error.status === 404 ? 'UNAVAILABLE' : 'UNKNOWN';
}

function useHistoryText() {
  const { t, i18n } = useTranslation('configHistory');
  const tx = t as unknown as LooseText;
  /** a code this version does not know yet is shown as it is */
  const label = (group: string, code: string) => tx(`${group}.${code}`, { defaultValue: code });
  const value = (input: ChangeValue | undefined) =>
    input === null || input === undefined || input === ''
      ? t('values.none')
      : typeof input === 'boolean'
        ? t(input ? 'values.on' : 'values.off')
        : String(input);
  const change = (item: HistoryChange) => {
    const field = label('fields', item.field);
    if (item.field === 'other') return field;
    if (!('before' in item)) return t('change.named', { field });
    return item.before === null
      ? t('change.set', { field, after: value(item.after) })
      : t('change.values', { field, before: value(item.before), after: value(item.after) });
  };
  const time = new Intl.DateTimeFormat(i18n.language === 'en' ? 'en-GB' : 'th-TH', {
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  return { t, label, change, time: (at: string) => time.format(new Date(at)) };
}

export function ConfigHistoryPage({
  api,
  onSignIn,
}: {
  api: ConfigHistoryApi;
  onSignIn?: () => void;
}) {
  const { t, label, change, time } = useHistoryText();
  const ready = useShellTokens();
  const [module, setModule] = useState<HistoryModule | typeof ALL>(ALL);
  const [actorId, setActorId] = useState<string>(ALL);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [object, setObject] = useState<HistoryItem['object'] | null>(null);
  const [round, setRound] = useState(0);
  const [actors, setActors] = useState<{ id: string; name: string }[]>([]);
  const [page, setPage] = useState<HistoryPage>();
  const [failure, setFailure] = useState<Failure>();
  const [busy, setBusy] = useState<'list' | 'more' | 'export'>();
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);

  const window_ = dayWindow(from, to);
  const filter: HistoryFilter = {
    ...(module !== ALL ? { module } : {}),
    ...(actorId !== ALL ? { actorId } : {}),
    ...(object?.id ? { objectId: object.id } : {}),
    ...window_,
  };
  const filterKey = window_ ? JSON.stringify(filter) : 'invalid';

  const begin = (kind: 'list' | 'more' | 'export') => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(kind);
    setFailure(undefined);
    return controller.signal;
  };

  useEffect(() => {
    if (filterKey === 'invalid') {
      request.current?.abort();
      setBusy(undefined);
      return;
    }
    const signal = begin('list');
    setNotice('');
    api(filter, signal).then(
      (next) => {
        if (signal.aborted) return;
        setPage(next);
        if (next.actors) setActors(next.actors);
        setBusy(undefined);
      },
      (error: unknown) => {
        if (signal.aborted) return;
        // rows of another filter must not stay under the new one
        setPage(undefined);
        setFailure(failureOf(error));
        setBusy(undefined);
      },
    );
    return () => request.current?.abort();
    // `filterKey` stands for `filter`, which is a new object on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, filterKey, round]);

  const more = async (cursor: string) => {
    const signal = begin('more');
    try {
      const next = await api({ ...filter, cursor }, signal);
      if (signal.aborted) return;
      setPage((current) => ({
        items: [...(current?.items ?? []), ...next.items],
        nextCursor: next.nextCursor,
      }));
      setNotice(t('moreLoaded', { count: next.items.length }));
      setBusy(undefined);
    } catch (error) {
      if (signal.aborted) return;
      setFailure(failureOf(error));
      setBusy(undefined);
    }
  };

  const exportCsv = async () => {
    const signal = begin('export');
    setNotice(t('export.working'));
    try {
      const { items, truncated } = await collectForExport(api, filter, signal);
      if (signal.aborted) return;
      const csv = toCsv([
        [
          t('columns.at'),
          t('columns.module'),
          t('columns.action'),
          t('columns.objectType'),
          t('columns.object'),
          t('columns.actor'),
          t('columns.changes'),
          t('columns.reason'),
          t('columns.objectId'),
          t('columns.actorId'),
        ],
        ...items.map((item) => [
          item.at,
          label('modules', item.module),
          label('actions', item.action),
          label('objects', item.object.type),
          item.object.name ?? '',
          item.actor.name ?? '',
          item.changes.map(change).join('; '),
          item.reason ?? '',
          item.object.id ?? '',
          item.actor.id ?? '',
        ]),
      ]);
      const href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = `config-history-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(href), 0);
      setNotice(
        truncated
          ? t('export.truncated', { count: EXPORT_MAX_ROWS })
          : t('export.done', { count: items.length }),
      );
      setBusy(undefined);
    } catch (error) {
      if (signal.aborted) return;
      setNotice('');
      setFailure(failureOf(error));
      setBusy(undefined);
    }
  };

  if (!ready)
    return (
      <main className="ch-root" aria-busy="true">
        <p className="ch-muted">{t('loading')}</p>
      </main>
    );

  const filtered = Object.keys(filter).length > 0;
  const clear = () => {
    setModule(ALL);
    setActorId(ALL);
    setFrom('');
    setTo('');
    setObject(null);
  };
  const blocked = failure === 'FORBIDDEN' || failure === 'UNAVAILABLE' || failure === 'SIGNED_OUT';
  return (
    <main className="ch-root">
      <header className="ch-head">
        <h1 ref={heading} tabIndex={-1}>
          {t('title')}
        </h1>
        <p className="ch-muted">{t('intro')}</p>
      </header>

      {blocked ? null : (
        <div className="ch-filters" role="group" aria-label={t('filters.label')}>
          <Select
            label={t('filters.module')}
            selectedKey={module}
            options={[
              { id: ALL, label: t('filters.allModules') },
              ...HISTORY_MODULES.map((id) => ({ id, label: label('modules', id) })),
            ]}
            onSelectionChange={(key) => setModule(key as HistoryModule | typeof ALL)}
          />
          <Select
            label={t('filters.actor')}
            selectedKey={actorId}
            options={[
              { id: ALL, label: t('filters.allActors') },
              ...actors.map(({ id, name }) => ({ id, label: name })),
            ]}
            onSelectionChange={(key) => setActorId(String(key))}
          />
          <TextField type="date" label={t('filters.from')} value={from} onChange={setFrom} />
          <TextField
            type="date"
            label={t('filters.to')}
            value={to}
            onChange={setTo}
            isInvalid={!window_}
            errorMessage={t('filters.invalidDates')}
          />
          <Button
            isDisabled={!page?.items.length || !!busy || !window_}
            onPress={() => void exportCsv()}
          >
            {t('export.action')}
          </Button>
        </div>
      )}

      {object ? (
        <p className="ch-object">
          <span>
            {t('filters.object', {
              type: label('objects', object.type),
              name: object.name ?? t('unnamed'),
            })}
          </span>
          <Button
            size="sm"
            onPress={() => {
              setObject(null);
              // this button goes away with the filter
              heading.current?.focus();
            }}
          >
            {t('filters.clearObject')}
          </Button>
        </p>
      ) : null}

      <p className="ch-notice" role="status">
        {notice}
      </p>

      {failure ? (
        <section role="alert" className="ch-alert">
          <p>{t(`errors.${failure}`)}</p>
          {failure === 'SIGNED_OUT' && onSignIn ? (
            <Button onPress={onSignIn}>{t('signIn')}</Button>
          ) : null}
          {failure === 'UNKNOWN' ? (
            <Button onPress={() => setRound((value) => value + 1)}>{t('retry')}</Button>
          ) : null}
        </section>
      ) : null}

      {!page && busy === 'list' ? (
        <div className="ch-skeleton" role="status" aria-label={t('loading')}>
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      ) : null}

      {page && !page.items.length ? (
        <div className="ch-empty">
          <p>{t(filtered ? 'emptyFiltered' : 'empty')}</p>
          {filtered ? <Button onPress={clear}>{t('filters.clear')}</Button> : null}
        </div>
      ) : null}

      {page?.items.length ? (
        <>
          <div
            className="ch-scroll"
            role="region"
            aria-label={t('tableRegion')}
            tabIndex={0}
            aria-busy={busy === 'list'}
            data-stale={busy === 'list' || undefined}
          >
            <Table aria-label={t('title')} className="ch-table">
              <TableHeader>
                <Column>{t('columns.at')}</Column>
                <Column isRowHeader>{t('columns.what')}</Column>
                <Column>{t('columns.changes')}</Column>
                <Column>{t('columns.actor')}</Column>
              </TableHeader>
              <TableBody>
                {page.items.map((item) => (
                  <Row key={item.id} id={item.id}>
                    <Cell>
                      <time dateTime={item.at} className="ch-time">
                        {time(item.at)}
                      </time>
                    </Cell>
                    <Cell>
                      <span className="ch-block ch-strong">
                        {t('what', {
                          action: label('actions', item.action),
                          type: label('objects', item.object.type),
                        })}
                      </span>
                      {item.object.name ? (
                        <bdi className="ch-block ch-wrap">{item.object.name}</bdi>
                      ) : null}
                      <span className="ch-block ch-muted">{label('modules', item.module)}</span>
                      {item.object.id && item.object.name && !object ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ch-only"
                          aria-label={t('filters.onlyThisOf', { name: item.object.name })}
                          onPress={() => {
                            setObject(item.object);
                            heading.current?.focus();
                          }}
                        >
                          {t('filters.onlyThis')}
                        </Button>
                      ) : null}
                    </Cell>
                    <Cell>
                      <Changes item={item} />
                    </Cell>
                    <Cell>
                      <bdi className="ch-wrap">{item.actor.name ?? t('unknownActor')}</bdi>
                    </Cell>
                  </Row>
                ))}
              </TableBody>
            </Table>
          </div>
          {page.nextCursor ? (
            <Button isDisabled={!!busy} onPress={() => void more(page.nextCursor!)}>
              {t(busy === 'more' ? 'loading' : 'more')}
            </Button>
          ) : (
            <p className="ch-muted">{t('end')}</p>
          )}
        </>
      ) : null}
    </main>
  );
}

function Changes({ item }: { item: HistoryItem }) {
  const { t, change } = useHistoryText();
  const [open, setOpen] = useState(false);
  const extra = item.changes.length - SHOWN_CHANGES;
  const shown = open || extra <= 1 ? item.changes : item.changes.slice(0, SHOWN_CHANGES);
  return (
    <div className="ch-changes">
      {item.changes.length ? (
        <ul>
          {shown.map((row) => (
            <li key={row.field} className="ch-wrap">
              {change(row)}
            </li>
          ))}
        </ul>
      ) : item.reason ? null : (
        <span className="ch-muted">{t('noDetail')}</span>
      )}
      {extra > 1 ? (
        <Button
          size="sm"
          variant="ghost"
          className="ch-more"
          aria-expanded={open}
          onPress={() => setOpen((value) => !value)}
        >
          {open ? t('change.less') : t('change.more', { count: extra })}
        </Button>
      ) : null}
      {item.reason ? (
        <p className="ch-wrap ch-muted">{t('reason', { reason: item.reason })}</p>
      ) : null}
    </div>
  );
}
