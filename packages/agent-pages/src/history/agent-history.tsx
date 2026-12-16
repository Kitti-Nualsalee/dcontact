import { useEffect, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  Table,
  TableHeader,
  Column,
  TableBody,
  Row,
  Cell,
  useInShell,
} from '@d-contact/ui-react';
import {
  HistoryApiError,
  type AgentHistoryApi,
  type HistoryDetail,
  type HistoryItem,
  type HistorySummary,
} from './api.js';
import {
  ChannelBadge,
  ChannelFilter,
  ChatResultPanel,
  ChatTranscriptPanel,
  useChannelLabel,
  channelOf,
} from './chat-history.js';
import { TransferMarkLines, isTransferred } from './transfer-marks.js';
import { closedByKey } from './transcript.js';
import { useTranscript } from './use-transcript.js';
import {
  SUMMARY_PERIODS,
  channelFrom,
  channelsFrom,
  isChatChannel,
  dispositionCount,
  dispositionFrom,
  recordedDispositionName,
  filterHref,
  formatTalk,
  periodFrom,
  type HistoryChannel,
  type SummaryPeriod,
} from './model.js';
import './agent-history.css';

export interface AgentHistoryProps {
  api: AgentHistoryApi;
  identityKey: string;
  onSignIn?: () => void;
  /**
   * #1184 U4.2: keep the filters and the open item in the page's query (Console, default) — a host that
   * routes by its own URL (the Workspace) keeps them in memory instead
   */
  syncUrl?: boolean;
  /** the work to open first when the host keeps the URL to itself (`syncUrl: false`) */
  initialInteraction?: string;
}
type Props = AgentHistoryProps;

type SummaryState =
  | { phase: 'loading'; summary?: HistorySummary }
  | { phase: 'ready'; summary: HistorySummary }
  | { phase: 'error'; status: number };

/** readable time zone name such as "Indochina Time" — uses the IANA id when Intl has no name */
function zoneName(locale: string, timeZone: string): string {
  try {
    return (
      new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'longGeneric' })
        .formatToParts(new Date())
        .find((part) => part.type === 'timeZoneName')?.value ?? timeZone
    );
  } catch {
    return timeZone;
  }
}

const statusOf = (failure: unknown) => (failure instanceof HistoryApiError ? failure.status : 500);

export function AgentHistory(props: Props) {
  return <HistorySession key={props.identityKey} {...props} />;
}

function HistorySession({ api, onSignIn, syncUrl = true, initialInteraction }: Props) {
  const { t } = useTranslation('history');
  const channelName = useChannelLabel();
  // #1044 with web chat off the page looks exactly as before: no channel filter, column or wording
  const [channelsOn, setChannelsOn] = useState(false);
  const [offered, setOffered] = useState<HistoryChannel[]>([]);
  const ck = <K extends string>(key: K) => (channelsOn ? (`${key}Channels` as K) : key);
  const { locale } = useLocale();
  // inside a shell the shell owns the <main> landmark
  const Root = useInShell() ? 'div' : 'main';
  const initial = syncUrl ? new URL(window.location.href).searchParams : new URLSearchParams();
  const [period, setPeriod] = useState<SummaryPeriod>(() => periodFrom(initial.get('period')));
  const [disposition, setDisposition] = useState<string | null | undefined>(() =>
    dispositionFrom(initial.get('disposition')),
  );
  const [channel, setChannel] = useState<HistoryChannel | undefined>(() =>
    channelFrom(initial.get('channel')),
  );
  const [summaryState, setSummaryState] = useState<SummaryState>({ phase: 'loading' });
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState(() =>
    syncUrl ? initial.get('interaction') : (initialInteraction ?? null),
  );
  const [detail, setDetail] = useState<HistoryDetail>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<number>();
  const [revision, setRevision] = useState(0);
  const [pageCursor, setPageCursor] = useState<string>();
  const summary = summaryState.phase === 'ready' ? summaryState.summary : undefined;
  const windowFrom = summary?.period.from ?? null;
  const windowTo = summary?.period.to ?? null;
  const format = (value: string | null) =>
    value
      ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }).format(
          new Date(value),
        )
      : t('unavailable');
  const dispositionLabel = (value: string | null) =>
    value === 'CUSTOMER_ASSISTED'
      ? t('assisted')
      : value === 'FOLLOW_UP_REQUIRED'
        ? t('followUp')
        : (value ?? t('unavailable'));
  const rowLabel = (row: {
    disposition: string | null;
    dispositionName?: { th: string; en: string } | null;
  }) => recordedDispositionName(row, locale) ?? dispositionLabel(row.disposition);
  const groupLabel = (value: string | null) =>
    value === null ? t('summary.noDisposition') : dispositionLabel(value);

  useEffect(() => {
    if (selected) return;
    let active = true;
    setSummaryState((current) => ({
      phase: 'loading',
      summary: current.phase === 'error' ? undefined : current.summary,
    }));
    void api
      .summary(period, channel)
      .then((result) => {
        if (active) {
          setSummaryState({ phase: 'ready', summary: result });
          const channels = channelsFrom(result.channels);
          if (channels.some(isChatChannel)) {
            setChannelsOn(true);
            setOffered(channels);
          }
        }
      })
      .catch((failure: unknown) => {
        if (active) setSummaryState({ phase: 'error', status: statusOf(failure) });
      });
    return () => {
      active = false;
    };
  }, [api, selected, period, channel, revision]);

  useEffect(() => {
    if (!selected && summaryState.phase !== 'ready') {
      // the list waits for the period from the summary so the numbers and the list use the same period
      setLoading(summaryState.phase === 'loading');
      return;
    }
    let active = true;
    setLoading(true);
    setError(undefined);
    setDetail(undefined);
    if (!selected && !pageCursor) setItems([]);
    const request = selected
      ? api.result(selected)
      : api.list(pageCursor, { from: windowFrom, to: windowTo, disposition, channel });
    void request
      .then((result) => {
        if (!active) return;
        if ('items' in result) {
          setItems((current) => (pageCursor ? [...current, ...result.items] : result.items));
          setCursor(result.nextCursor);
        } else setDetail(result);
      })
      .catch((failure: unknown) => {
        if (active) setError(statusOf(failure));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // summaryState.phase changes with the revision/period — do not include the whole object, to avoid reloading
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    api,
    selected,
    pageCursor,
    revision,
    windowFrom,
    windowTo,
    disposition,
    channel,
    summaryState.phase,
  ]);

  // a call has no conversation; a chat (or an item whose channel is not known yet, e.g. a pasted link) loads it
  const selectedItem = selected ? items.find((item) => item.interactionId === selected) : undefined;
  const { state: transcriptState, retry: retryTranscript } = useTranscript(
    api.transcript,
    selected,
    !!selected && (!selectedItem || isChatChannel(channelOf(selectedItem))),
  );

  function open(interactionId?: string) {
    if (syncUrl) {
      const url = new URL(window.location.href);
      if (interactionId) url.searchParams.set('interaction', interactionId);
      else url.searchParams.delete('interaction');
      window.history.replaceState(null, '', url);
    }
    setSelected(interactionId ?? null);
    setPageCursor(undefined);
  }
  function applyFilter(
    nextPeriod: SummaryPeriod,
    nextDisposition: string | null | undefined,
    // wrapped so that "every channel" (`undefined`) can be asked for, and leaving it out keeps the current one
    change?: { channel: HistoryChannel | undefined },
  ) {
    const nextChannel = change ? change.channel : channel;
    if (syncUrl)
      window.history.replaceState(
        null,
        '',
        filterHref(window.location.href, nextPeriod, nextDisposition, nextChannel),
      );
    setPeriod(nextPeriod);
    setDisposition(nextDisposition);
    setChannel(nextChannel);
    setPageCursor(undefined);
  }
  const failure = summaryState.phase === 'error' ? summaryState.status : error;
  const errorKey =
    failure === 401
      ? 'unauthorized'
      : failure === 403
        ? 'forbidden'
        : failure === 404
          ? 'notFound'
          : 'failed';
  const periodLabel = (key: SummaryPeriod) => t(`summary.period.${key}`);
  const shownSummary = summaryState.phase === 'error' ? undefined : summaryState.summary;
  const range = (() => {
    if (!shownSummary?.period.from || !shownSummary.period.to) return t('summary.allTime');
    const dates = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeZone: shownSummary.period.timeZone,
    });
    const from = new Date(shownSummary.period.from);
    const last = new Date(new Date(shownSummary.period.to).getTime() - 1);
    const fromText = dates.format(from);
    const lastText = dates.format(last);
    return fromText === lastText ? fromText : `${fromText} – ${lastText}`;
  })();
  const transcript = transcriptState.phase === 'ready' ? transcriptState.transcript : undefined;
  const closedBy = transcript ? closedByKey(transcript.endReason) : null;
  const detailChannel: HistoryChannel | undefined = selectedItem
    ? channelOf(selectedItem)
    : transcript?.channel;
  const transfers = items.some(isTransferred);
  const filterCount = shownSummary
    ? dispositionCount(shownSummary.byDisposition, shownSummary.completed, disposition)
    : undefined;
  return (
    <Root className="ah-root">
      <h1>{t('title')}</h1>
      <p>{t(ck('readOnly'))}</p>
      {selected ? (
        <Button onPress={() => open()}>{t('back')}</Button>
      ) : (
        <section className="ah-summary" aria-labelledby="ah-summary-title">
          <div className="ah-summary-head">
            <h2 id="ah-summary-title">{t('summary.title')}</h2>
            <div className="ah-segmented" role="group" aria-label={t('summary.periodLabel')}>
              {SUMMARY_PERIODS.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={period === key}
                  onClick={() => applyFilter(key, disposition)}
                >
                  {periodLabel(key)}
                </button>
              ))}
            </div>
            {channelsOn ? (
              <ChannelFilter
                value={channel}
                channels={offered}
                onChange={(next) => applyFilter(period, disposition, { channel: next })}
              />
            ) : null}
            <Button
              isDisabled={loading || summaryState.phase === 'loading'}
              onPress={() => {
                setPageCursor(undefined);
                setRevision((current) => current + 1);
              }}
            >
              {t('refresh')}
            </Button>
          </div>
          {shownSummary ? (
            <>
              <p className="ah-range">
                {t('summary.range', {
                  range,
                  timeZone: zoneName(locale, shownSummary.period.timeZone),
                })}
              </p>
              <dl className="ah-metrics">
                <div className="ah-metric">
                  <dt>{t('summary.completed')}</dt>
                  <dd>
                    <button
                      type="button"
                      className="ah-metric-value"
                      aria-pressed={disposition === undefined}
                      aria-label={t('summary.showAll', { count: shownSummary.completed })}
                      onClick={() => applyFilter(period, undefined)}
                    >
                      {shownSummary.completed}
                    </button>
                  </dd>
                </div>
                <div className="ah-metric">
                  <dt>{t('summary.talk')}</dt>
                  <dd>
                    {shownSummary.talk.averageSeconds === null ? (
                      <span className="ah-metric-empty">{t('summary.noTalk')}</span>
                    ) : (
                      <span className="ah-metric-value">
                        {formatTalk(shownSummary.talk.averageSeconds)}
                      </span>
                    )}
                    <span className="ah-metric-note">
                      {t('summary.talkBasis', { count: shownSummary.talk.measuredCount })}
                    </span>
                  </dd>
                </div>
              </dl>
              {shownSummary.byDisposition.length ? (
                <>
                  <h3>{t('summary.byDisposition')}</h3>
                  <ul className="ah-breakdown">
                    {shownSummary.byDisposition.map((group) => (
                      <li key={group.disposition ?? ''}>
                        <button
                          type="button"
                          aria-pressed={disposition === group.disposition}
                          onClick={() =>
                            applyFilter(
                              period,
                              disposition === group.disposition ? undefined : group.disposition,
                            )
                          }
                        >
                          <span>{groupLabel(group.disposition)}</span>
                          <span className="ah-count">{group.count}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </>
          ) : summaryState.phase === 'loading' ? (
            <div className="ah-metrics ah-placeholder" aria-hidden="true">
              <div className="ah-metric" />
              <div className="ah-metric" />
            </div>
          ) : null}
        </section>
      )}
      {loading ? <p role="status">{t('loading')}</p> : null}
      {failure ? (
        <section role="alert">
          <p>{t(errorKey)}</p>
          {failure === 401 && onSignIn ? <Button onPress={onSignIn}>{t('signIn')}</Button> : null}
          <Button onPress={() => setRevision((current) => current + 1)}>{t('retry')}</Button>
        </section>
      ) : null}
      {!selected && shownSummary && !failure ? (
        <h2 className="ah-list-title">
          {t(ck('summary.listTitle'), {
            period: periodLabel(period),
            channel: channelName(channel),
            disposition:
              disposition === undefined ? t('summary.allDispositions') : groupLabel(disposition),
            count: filterCount ?? 0,
          })}
        </h2>
      ) : null}
      {!selected && !failure && !loading && summary && items.length === 0 ? (
        <div className="ch-empty">
          <p>
            {disposition !== undefined
              ? t('summary.emptyFiltered')
              : channel && channelsOn
                ? t('summary.emptyChannel', { channel: channelName(channel) })
                : period === 'all'
                  ? t(ck('empty'))
                  : t(ck('summary.emptyPeriod'))}
          </p>
          {channel && channelsOn ? (
            <Button onPress={() => applyFilter(period, disposition, { channel: undefined })}>
              {t('summary.showAllChannels')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!selected && items.length > 0 ? (
        <div className="ah-scroll">
          <Table aria-label={t(ck('list'))}>
            <TableHeader>
              <Column isRowHeader>{t('interaction')}</Column>
              {channelsOn ? <Column>{t('channel')}</Column> : null}
              <Column>{t('started')}</Column>
              <Column>{t('ended')}</Column>
              <Column>{t('disposition')}</Column>
              {transfers ? <Column>{t('transfer.column')}</Column> : null}
              <Column>{t('recorded')}</Column>
              <Column>{t('source')}</Column>
              <Column>{t('open')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.interactionId} id={item.interactionId}>
                  <Cell>{item.interactionId}</Cell>
                  {channelsOn ? (
                    <Cell>
                      <ChannelBadge channel={channelOf(item)} />
                    </Cell>
                  ) : null}
                  <Cell>{format(item.startedAt)}</Cell>
                  <Cell>{format(item.endedAt)}</Cell>
                  <Cell>{rowLabel(item)}</Cell>
                  {transfers ? (
                    <Cell>
                      <TransferMarkLines item={item} />
                    </Cell>
                  ) : null}
                  <Cell>{format(item.recordedAt)}</Cell>
                  <Cell>{t(item.recordedAtSource)}</Cell>
                  <Cell>
                    <Button
                      aria-label={t('openItem', { interactionId: item.interactionId })}
                      onPress={() => open(item.interactionId)}
                    >
                      {t('open')}
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {!selected && cursor && !failure ? (
        <Button isDisabled={loading} onPress={() => setPageCursor(cursor)}>
          {t('more')}
        </Button>
      ) : null}
      {selected && detail && !error && isChatChannel(detailChannel) ? (
        <article className="ch-detail">
          <div className="ch-head">
            {/* the visitor's label comes with the conversation, the same one the Agent saw in Workspace */}
            <h2>
              {transcript?.visitorLabel
                ? detailChannel === 'LINE'
                  ? t('chat.lineCustomer', { name: transcript.visitorLabel })
                  : t('chat.visitor', { code: transcript.visitorLabel })
                : t('chat.heading')}
            </h2>
            <ChannelBadge channel={detailChannel ?? 'WEBCHAT'} />
          </div>
          <p className="ch-sub">
            {transcript?.queueName ? `${t('chat.queue')}: ${transcript.queueName} · ` : ''}
            {detail.interactionId}
          </p>
          <div className="ch-grid">
            <ChatTranscriptPanel
              state={transcriptState}
              onRetry={retryTranscript}
              agentName={t('chat.sender.agent')}
              channel={detailChannel}
            />
            <ChatResultPanel
              rows={[
                { label: t('disposition'), value: rowLabel(detail) },
                ...(transcript
                  ? [
                      {
                        label: t('chat.customer'),
                        value: transcript.customerLinked ? t('chat.linked') : t('chat.unlinked'),
                      },
                    ]
                  : []),
                ...(closedBy
                  ? [{ label: t('chat.closedByLabel'), value: t(`chat.closedBy.${closedBy}`) }]
                  : []),
                ...(selectedItem
                  ? [{ label: t('started'), value: format(selectedItem.startedAt) }]
                  : []),
                { label: t('recorded'), value: format(detail.recordedAt) },
              ]}
              note={detail.note}
              noteLabel={t('note')}
              noNote={t('noNote')}
            />
          </div>
        </article>
      ) : null}
      {selected && detail && !error && !isChatChannel(detailChannel) ? (
        <article>
          <h2>{t('detail')}</h2>
          <p>{detail.interactionId}</p>
          <p>{rowLabel(detail)}</p>
          {selectedItem && isTransferred(selectedItem) ? (
            <p>
              <TransferMarkLines item={selectedItem} />
            </p>
          ) : null}
          <time dateTime={detail.recordedAt}>{format(detail.recordedAt)}</time>
          <p>{t(detail.recordedAtSource)}</p>
          {detail.legacy ? <p>{t('legacy')}</p> : null}
          <h3>{t('note')}</h3>
          <p className="ah-note">{detail.note || t('noNote')}</p>
        </article>
      ) : null}
    </Root>
  );
}
