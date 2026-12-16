import { useEffect, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  Cell,
  Column,
  Row,
  Select,
  Table,
  TableBody,
  TableHeader,
  useInShell,
} from '@d-contact/ui-react';
import {
  ChannelBadge,
  ChannelFilter,
  ChatResultPanel,
  ChatTranscriptPanel,
  channelOf,
  useChannelLabel,
} from '../history/chat-history.js';
import { TransferMarkLines, isTransferred } from '../history/transfer-marks.js';
import { closedByKey } from '../history/transcript.js';
import { useTranscript } from '../history/use-transcript.js';
import {
  SUMMARY_PERIODS,
  channelFrom,
  channelsFrom,
  isChatChannel,
  dispositionFrom,
  recordedDispositionName,
  filterHref,
  formatTalk,
  periodFrom,
  type HistoryChannel,
  type SummaryPeriod,
} from '../history/model.js';
import {
  TeamHistoryApiError,
  type AgentRef,
  type TeamHistoryApi,
  type TeamHistoryDetail,
  type TeamHistoryItem,
  type TeamHistorySummary,
  type TeamOption,
} from './api.js';
import '../history/agent-history.css';
import './team-history.css';

export interface TeamHistoryProps {
  api: TeamHistoryApi;
  identityKey: string;
  onSignIn?: () => void;
  /**
   * #1185 U5: whether the page keeps its filters and open work in the URL query (the Console). The Workspace
   * keeps them in memory, so its route stays its own
   */
  syncUrl?: boolean;
  /** the work to open first when the host keeps the URL to itself (`syncUrl: false`) */
  initialInteraction?: string;
}
type Props = TeamHistoryProps;

type SummaryState =
  | { phase: 'loading'; summary?: TeamHistorySummary }
  | { phase: 'ready'; summary: TeamHistorySummary }
  | { phase: 'error'; status: number };

const ALL = '__all__';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uuidParam = (value: string | null) => (value && UUID.test(value) ? value : undefined);
const statusOf = (failure: unknown) =>
  failure instanceof TeamHistoryApiError ? failure.status : 500;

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

/** write the team/Agent filters into the current URL while keeping other parameters */
function scopeHref(href: string, teamId: string | undefined, agentId: string | undefined) {
  const url = new URL(href);
  if (teamId) url.searchParams.set('team', teamId);
  else url.searchParams.delete('team');
  if (agentId) url.searchParams.set('agent', agentId);
  else url.searchParams.delete('agent');
  return url.toString();
}

/** #986 team work history and summary — a Supervisor sees their own team; an Admin picks a team or views all teams */
export function TeamHistory(props: Props) {
  return <TeamHistorySession key={props.identityKey} {...props} />;
}

function TeamHistorySession({ api, onSignIn, syncUrl = true, initialInteraction }: Props) {
  const { t } = useTranslation('teamHistory');
  const { t: chatText } = useTranslation('history');
  const channelName = useChannelLabel();
  // #1044 with web chat off the page looks exactly as before: no channel filter, column or wording
  const [channelsOn, setChannelsOn] = useState(false);
  const [offered, setOffered] = useState<HistoryChannel[]>([]);
  const ck = <K extends string>(key: K) => (channelsOn ? (`${key}Channels` as K) : key);
  const { locale } = useLocale();
  const Root = useInShell() ? 'div' : 'main';
  const initial = syncUrl ? new URL(window.location.href).searchParams : new URLSearchParams();
  const [period, setPeriod] = useState<SummaryPeriod>(() => periodFrom(initial.get('period')));
  const [disposition, setDisposition] = useState<string | null | undefined>(() =>
    dispositionFrom(initial.get('disposition')),
  );
  const [channel, setChannel] = useState<HistoryChannel | undefined>(() =>
    channelFrom(initial.get('channel')),
  );
  const [teamId, setTeamId] = useState<string | undefined>(() => uuidParam(initial.get('team')));
  const [agentId, setAgentId] = useState<string | undefined>(() => uuidParam(initial.get('agent')));
  const [teams, setTeams] = useState<{ allTeams: boolean; items: TeamOption[] }>();
  const [teamsError, setTeamsError] = useState<number>();
  const [summaryState, setSummaryState] = useState<SummaryState>({ phase: 'loading' });
  const [items, setItems] = useState<TeamHistoryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState(() =>
    syncUrl ? initial.get('interaction') : (initialInteraction ?? null),
  );
  const [detail, setDetail] = useState<TeamHistoryDetail>();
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
  const agentName = (agent: AgentRef) => agent.displayName ?? t('unknownAgent');

  useEffect(() => {
    // reload only on pressing "Try again" after the team list failed to load
    if (teams) return;
    let active = true;
    setTeamsError(undefined);
    void api
      .teams()
      .then((result) => {
        if (active) setTeams(result);
      })
      .catch((failure: unknown) => {
        if (active) setTeamsError(statusOf(failure));
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, revision]);

  useEffect(() => {
    if (selected) return;
    let active = true;
    setSummaryState((current) => ({
      phase: 'loading',
      summary: current.phase === 'error' ? undefined : current.summary,
    }));
    void api
      .summary(period, teamId, channel)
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
  }, [api, selected, period, teamId, channel, revision]);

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
      ? api.item(selected)
      : api.list(pageCursor, {
          from: windowFrom,
          to: windowTo,
          disposition,
          channel,
          teamId,
          agentId,
        });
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
    // summaryState.phase changes with the revision/period/team — do not include the whole object, to avoid reloading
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
    teamId,
    agentId,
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
  function applyScope(nextTeam: string | undefined, nextAgent: string | undefined) {
    if (syncUrl)
      window.history.replaceState(null, '', scopeHref(window.location.href, nextTeam, nextAgent));
    setTeamId(nextTeam);
    setAgentId(nextAgent);
    setPageCursor(undefined);
  }
  // wait for the team list before showing content: the role-based text and team selector sit above the summary, and showing them later makes the page jump
  if (!teams)
    return (
      <Root className="ah-root">
        <h1>{t('title')}</h1>
        {teamsError ? (
          <section role="alert">
            <p>
              {t(teamsError === 401 ? 'unauthorized' : teamsError === 403 ? 'forbidden' : 'failed')}
            </p>
            {teamsError === 401 && onSignIn ? (
              <Button onPress={onSignIn}>{t('signIn')}</Button>
            ) : null}
            <Button onPress={() => setRevision((current) => current + 1)}>{t('retry')}</Button>
          </section>
        ) : (
          <p role="status">{t('loading')}</p>
        )}
      </Root>
    );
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
    const fromText = dates.format(new Date(shownSummary.period.from));
    const lastText = dates.format(new Date(new Date(shownSummary.period.to).getTime() - 1));
    return fromText === lastText ? fromText : `${fromText} – ${lastText}`;
  })();
  const transcript = transcriptState.phase === 'ready' ? transcriptState.transcript : undefined;
  const closedBy = transcript ? closedByKey(transcript.endReason) : null;
  const selectedAgent = shownSummary?.byAgent.find((row) => row.agent.id === agentId);
  // counts for the selected filters: disposition counts per Agent are not in the summary, so they are shown when either one is selected
  const filterCount = shownSummary
    ? agentId
      ? disposition === undefined
        ? selectedAgent?.completed
        : undefined
      : disposition === undefined
        ? shownSummary.completed
        : (shownSummary.byDisposition.find((group) => group.disposition === disposition)?.count ??
          0)
    : undefined;
  const transfers = items.some(isTransferred);
  const teamLabel = (team: TeamOption) =>
    team.isActive ? team.name : t('teamInactive', { name: team.name });
  return (
    <Root className="ah-root">
      <h1>{t('title')}</h1>
      <p>{teams.allTeams ? t(ck('readOnlyAdmin')) : t(ck('readOnlySupervisor'))}</p>
      <p className="th-note">{t(ck('evidenceNote'))}</p>
      {selected ? (
        <Button onPress={() => open()}>{t('back')}</Button>
      ) : (
        <>
          {teams?.allTeams ? (
            <div className="th-scope">
              <Select
                label={t('team')}
                selectedKey={teamId ?? ALL}
                onSelectionChange={(value) => {
                  const next = String(value ?? ALL);
                  applyScope(next === ALL ? undefined : next, undefined);
                }}
                options={[
                  { id: ALL, label: t('allTeams') },
                  ...teams.items.map((team) => ({ id: team.id, label: teamLabel(team) })),
                ]}
              />
            </div>
          ) : teams?.items[0] ? (
            <p className="th-scope">
              {t('team')}: <strong>{teamLabel(teams.items[0])}</strong>
            </p>
          ) : null}
          <section className="ah-summary" aria-labelledby="th-summary-title">
            <div className="ah-summary-head">
              <h2 id="th-summary-title">{t('summary.title')}</h2>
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
                        aria-pressed={disposition === undefined && agentId === undefined}
                        aria-label={t('summary.showAll', { count: shownSummary.completed })}
                        onClick={() => {
                          applyScope(teamId, undefined);
                          applyFilter(period, undefined);
                        }}
                      >
                        {shownSummary.completed}
                      </button>
                      {shownSummary.contacts !== undefined &&
                      shownSummary.contacts < shownSummary.completed ? (
                        <span className="ah-metric-note">
                          {t('summary.contacts', { count: shownSummary.contacts })}
                        </span>
                      ) : null}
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
                {shownSummary.byAgent.length ? (
                  <>
                    <h3>{t('summary.byAgent')}</h3>
                    <ul className="ah-breakdown">
                      {shownSummary.byAgent.map((row) => (
                        <li key={row.agent.id}>
                          <button
                            type="button"
                            aria-pressed={agentId === row.agent.id}
                            aria-label={
                              row.talk.averageSeconds === null
                                ? t('summary.agentCountNoTalk', {
                                    agent: agentName(row.agent),
                                    count: row.completed,
                                  })
                                : t('summary.agentCount', {
                                    agent: agentName(row.agent),
                                    count: row.completed,
                                    talk: formatTalk(row.talk.averageSeconds),
                                  })
                            }
                            onClick={() =>
                              applyScope(
                                teamId,
                                agentId === row.agent.id ? undefined : row.agent.id,
                              )
                            }
                          >
                            <span>{agentName(row.agent)}</span>
                            <span className="ah-count">{row.completed}</span>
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
        </>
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
          {/* both Agent and disposition selected: the summary has no count for this pair, so no count is shown rather than guessing from the loaded page */}
          {t(ck(filterCount === undefined ? 'summary.listTitleNoCount' : 'summary.listTitle'), {
            period: periodLabel(period),
            channel: channelName(channel),
            agent: selectedAgent ? agentName(selectedAgent.agent) : t('allAgents'),
            disposition:
              disposition === undefined ? t('summary.allDispositions') : groupLabel(disposition),
            count: filterCount,
          })}
        </h2>
      ) : null}
      {!selected && !failure && !loading && summary && items.length === 0 ? (
        <div className="ch-empty">
          <p>
            {disposition !== undefined || agentId !== undefined
              ? t('summary.emptyFiltered')
              : channel && channelsOn
                ? chatText('summary.emptyChannel', { channel: channelName(channel) })
                : period === 'all'
                  ? t(ck('empty'))
                  : t(ck('summary.emptyPeriod'))}
          </p>
          {channel && channelsOn ? (
            <Button onPress={() => applyFilter(period, disposition, { channel: undefined })}>
              {chatText('summary.showAllChannels')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!selected && items.length > 0 ? (
        <div className="ah-scroll">
          <Table aria-label={t('list')}>
            <TableHeader>
              <Column isRowHeader>{t('agent')}</Column>
              {teams?.allTeams && !teamId ? <Column>{t('team')}</Column> : null}
              {channelsOn ? <Column>{chatText('channel')}</Column> : null}
              <Column>{t('started')}</Column>
              <Column>{t('talk')}</Column>
              <Column>{t('disposition')}</Column>
              {transfers ? <Column>{chatText('transfer.column')}</Column> : null}
              <Column>{t('recorded')}</Column>
              <Column>{t('open')}</Column>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <Row key={item.interactionId} id={item.interactionId}>
                  <Cell>{agentName(item.agent)}</Cell>
                  {teams?.allTeams && !teamId ? (
                    <Cell>{item.team.name ?? t('unavailable')}</Cell>
                  ) : null}
                  {channelsOn ? (
                    <Cell>
                      <ChannelBadge channel={channelOf(item)} />
                    </Cell>
                  ) : null}
                  <Cell>{format(item.startedAt)}</Cell>
                  <Cell>
                    {item.talkSeconds === null ? t('unavailable') : formatTalk(item.talkSeconds)}
                  </Cell>
                  <Cell>{rowLabel(item)}</Cell>
                  {transfers ? (
                    <Cell>
                      <TransferMarkLines item={item} />
                    </Cell>
                  ) : null}
                  <Cell>{format(item.recordedAt)}</Cell>
                  <Cell>
                    <Button
                      aria-label={t('openItem', {
                        interactionId: item.interactionId,
                        agent: agentName(item.agent),
                      })}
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
      {selected && detail && !error && isChatChannel(channelOf(detail)) ? (
        <article className="ch-detail">
          <div className="ch-head">
            {/* the visitor's label comes with the conversation, the same one the Agent saw in Workspace */}
            <h2>
              {transcript?.visitorLabel
                ? channelOf(detail) === 'LINE'
                  ? chatText('chat.lineCustomer', { name: transcript.visitorLabel })
                  : chatText('chat.visitor', { code: transcript.visitorLabel })
                : chatText('chat.heading')}
            </h2>
            <ChannelBadge channel={channelOf(detail)} />
          </div>
          <p className="ch-sub">
            {t('agent')}: {agentName(detail.agent)} · {t('team')}:{' '}
            {detail.team.name ?? t('unavailable')}
            {transcript?.queueName ? ` · ${chatText('chat.queue')}: ${transcript.queueName}` : ''}
            {' · '}
            {detail.interactionId}
          </p>
          <div className="ch-grid">
            <ChatTranscriptPanel
              state={transcriptState}
              onRetry={retryTranscript}
              agentName={detail.agent.displayName ?? chatText('chat.sender.agent')}
              channel={channelOf(detail)}
            />
            <ChatResultPanel
              rows={[
                { label: t('disposition'), value: rowLabel(detail) },
                ...(transcript
                  ? [
                      {
                        label: chatText('chat.customer'),
                        value: transcript.customerLinked
                          ? chatText('chat.linked')
                          : chatText('chat.unlinked'),
                      },
                    ]
                  : []),
                ...(closedBy
                  ? [
                      {
                        label: chatText('chat.closedByLabel'),
                        value: chatText(`chat.closedBy.${closedBy}`),
                      },
                    ]
                  : []),
                { label: t('started'), value: format(detail.startedAt) },
                {
                  label: t('talk'),
                  value:
                    detail.talkSeconds === null ? t('unavailable') : formatTalk(detail.talkSeconds),
                },
                { label: t('recorded'), value: format(detail.recordedAt) },
              ]}
              note={detail.note}
              noteLabel={t('note')}
              noNote={t('noNote')}
            />
          </div>
        </article>
      ) : null}
      {selected && detail && !error && !isChatChannel(channelOf(detail)) ? (
        <article>
          <h2>{t('detail')}</h2>
          <p>{detail.interactionId}</p>
          <p>
            {t('agent')}: {agentName(detail.agent)} · {t('team')}:{' '}
            {detail.team.name ?? t('unavailable')}
          </p>
          <p>{rowLabel(detail)}</p>
          {isTransferred(detail) ? (
            <p>
              <TransferMarkLines item={detail} />
            </p>
          ) : null}
          <p>
            {t('talk')}:{' '}
            {detail.talkSeconds === null ? t('unavailable') : formatTalk(detail.talkSeconds)}
          </p>
          <time dateTime={detail.recordedAt}>{format(detail.recordedAt)}</time>
          {detail.legacy ? <p>{t('legacy')}</p> : null}
          <h3>{t('note')}</h3>
          <p className="ah-note">{detail.note ?? t('noNote')}</p>
        </article>
      ) : null}
    </Root>
  );
}
