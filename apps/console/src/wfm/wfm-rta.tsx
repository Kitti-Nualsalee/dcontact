/**
 * #1202 "Live adherence" for the team's Supervisor, a planner or an Admin: who is following the published
 * shift right now, who is out and for how long, with the day's timeline and the exceptions of one person.
 * The WFM service ticks the numbers; this page polls the board every 15 seconds (no WebSocket in round one)
 * and keeps the last table on screen when a poll fails.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  Row,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import {
  WfmApiError,
  type AlertView,
  type BoardRow,
  type BoardView,
  type CatalogEntry,
  type ExceptionStatus,
  type ExceptionView,
  type TimelineView,
  type WfmApi,
} from '@d-contact/agent-pages/wfm/model';
import { ListSkeleton, LoadAlert, useLoad } from '@d-contact/agent-pages/wfm';
import {
  barGeometry,
  boardPage,
  filterBoardRows,
  isOffSchedule,
  hourTicks,
  liveOutSec,
  outDurationText,
  pctBand,
  reasonName,
  stateColor,
  activityColor,
  timelineWindow,
  wfmErrorKey,
  zonedToUtcIso,
  type BoardStateFilter,
} from '@d-contact/agent-pages/wfm/model';
import '@d-contact/agent-pages/wfm.css';

interface Props {
  api: WfmApi;
  onSignIn?: () => void;
}

const POLL_MS = 15_000;
const TOAST_MS = 5000;
const ALL = '__all__';
const BUILT_IN_ACTIVITIES = ['WORK', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'OFFLINE'] as const;
const STATES = ['OFFLINE', 'AVAILABLE', 'RESERVED', 'BUSY', 'ACW', 'BREAK'] as const;
const STATE_FILTERS: readonly BoardStateFilter[] = [
  'ALL',
  'OUT',
  'IN',
  'OFF_SCHEDULE',
  ...STATES,
  'NONE',
];

const toast = (title: string, tone: 'success' | 'critical' = 'success') =>
  toastQueue.add({ title, tone }, { timeout: TOAST_MS });

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** a link to another Console view that keeps the tenant in the address */
function viewHref(view: string): string {
  const url = new URL(window.location.href);
  const tenant = url.searchParams.get('tenant');
  const next = new URLSearchParams({ ...(tenant ? { tenant } : {}), view });
  return `${url.pathname}?${next.toString()}`;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

interface Polled {
  board: BoardView;
  alerts: AlertView[];
}

type PollState = {
  data?: Polled;
  okAt?: number;
  error?: unknown;
  loaded: boolean;
  /** the filters changed and the table shown is still the old one */
  stale?: boolean;
};

/** the board and the open alerts, polled; a failed poll keeps what was shown and says since when */
function useBoardPoll(api: WfmApi, groupId?: string, teamId?: string) {
  const [state, setState] = useState<PollState>({ loaded: false });
  const pollRef = useRef<() => void>(() => undefined);
  const filterKey = `${groupId ?? ''}|${teamId ?? ''}`;
  const lastKey = useRef(filterKey);
  useEffect(() => {
    if (lastKey.current !== filterKey) {
      lastKey.current = filterKey;
      setState((current) =>
        current.data ? { ...current, stale: true, error: undefined } : { loaded: false },
      );
    }
    let active = true;
    let inflight = false;
    const poll = () => {
      if (inflight) return;
      inflight = true;
      Promise.all([api.rtaBoard({ groupId, teamId }), api.rtaAlerts(true)])
        .then(
          ([board, alerts]) => {
            if (active)
              setState({
                data: { board, alerts: alerts.items },
                okAt: Date.now(),
                loaded: true,
              });
          },
          (error: unknown) => {
            if (active) setState((current) => ({ ...current, error, loaded: true, stale: false }));
          },
        )
        .finally(() => {
          inflight = false;
        });
    };
    pollRef.current = poll;
    poll();
    const timer = setInterval(() => {
      if (!document.hidden) poll();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // the filters are strings; `api` is stable for a signed-in session
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, filterKey]);
  const refresh = useCallback(() => pollRef.current(), []);
  return [state, refresh] as const;
}

export function WfmRtaPage({ api, onSignIn }: Props) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const ready = useShellTokens();
  const [groupId, setGroupId] = useState(ALL);
  const [teamId, setTeamId] = useState(ALL);
  const [stateFilter, setStateFilter] = useState<BoardStateFilter>('ALL');
  const [pageNumber, setPageNumber] = useState(1);
  const [opened, setOpened] = useState<BoardRow | null>(null);
  const [groups] = useLoad(() => api.planningGroups(), 'rta-groups');
  // the catalog of teams is for an Admin or a planner; a Supervisor's team is chosen by the server
  const [teams, setTeams] = useState<CatalogEntry[]>([]);
  const [teamsLoaded, setTeamsLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    api.catalogTeams().then(
      (items) => {
        if (active) {
          setTeams(items);
          setTeamsLoaded(true);
        }
      },
      () => {
        if (active) setTeamsLoaded(true);
      },
    );
    return () => {
      active = false;
    };
  }, [api]);
  const [poll, refresh] = useBoardPoll(
    api,
    groupId === ALL ? undefined : groupId,
    teamId === ALL ? undefined : teamId,
  );
  const now = useNow(1000);
  const [acking, setAcking] = useState<string | null>(null);
  const alertsHeading = useRef<HTMLHeadingElement>(null);
  const board = poll.data?.board;
  const settings = board?.settings;
  const filtered = useMemo(
    () => filterBoardRows(board?.rows ?? [], stateFilter),
    [board, stateFilter],
  );
  const page = boardPage(filtered, pageNumber);
  if (!ready) return null;

  const clock = (iso: string | number | null | undefined) =>
    iso === null || iso === undefined
      ? '—'
      : new Date(iso).toLocaleTimeString(locale, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        });
  const hm = (iso: string) =>
    new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const activityName = (code: string | null) =>
    code === null
      ? '—'
      : (BUILT_IN_ACTIVITIES as readonly string[]).includes(code)
        ? t(`activity.${code as (typeof BUILT_IN_ACTIVITIES)[number]}`)
        : code;
  const stateName = (state: string | null) =>
    state === null
      ? t('adherence.state.NONE')
      : (STATES as readonly string[]).includes(state)
        ? t(`adherence.state.${state as (typeof STATES)[number]}`)
        : t('rta.unknownState');
  const forbidden =
    poll.loaded && !poll.data && poll.error instanceof WfmApiError && poll.error.status === 403;

  const acknowledge = (alert: AlertView) => {
    setAcking(alert.id);
    api.acknowledgeAlert(alert.id).then(
      () => {
        setAcking(null);
        toast(t('rta.alerts.acknowledged', { name: alert.userName }));
        // the pressed button leaves the list; keep the keyboard place at its heading
        alertsHeading.current?.focus();
        refresh();
      },
      (failure: unknown) => {
        setAcking(null);
        toast(t(`errors.${wfmErrorKey(failure).key}`), 'critical');
        refresh();
      },
    );
  };

  const groupOptions = [
    { id: ALL, label: t('rta.filter.allGroups') },
    ...(groups.data?.items ?? []).map((item) => ({ id: item.id, label: item.name })),
  ];
  const teamOptions = [
    { id: ALL, label: t('rta.filter.allTeams') },
    ...teams.map((item) => ({ id: item.id, label: item.name })),
  ];
  const stateOptions = STATE_FILTERS.map((value) => ({
    id: value,
    label: t(`rta.filter.state.${value}`),
  }));

  return (
    <main className="wfm-root">
      <header className="wfm-head">
        <h1 tabIndex={-1}>{t('rta.title')}</h1>
        <p className="wfm-muted">{t('rta.scope')}</p>
      </header>
      {forbidden ? (
        <section role="alert" className="wfm-alert">
          <p>{t('rta.forbidden')}</p>
        </section>
      ) : (
        <>
          <div className="wfm-toolbar wfm-toolbar-start">
            <Select
              className="wfm-filter-select"
              label={t('rta.filter.group')}
              options={groupOptions}
              selectedKey={groupId}
              onSelectionChange={(key) => {
                setGroupId(String(key));
                setPageNumber(1);
              }}
            />
            {!teamsLoaded ? (
              <div className="wfm-filter-select" aria-hidden="true" />
            ) : teams.length ? (
              <Select
                className="wfm-filter-select"
                label={t('rta.filter.team')}
                options={teamOptions}
                selectedKey={teamId}
                onSelectionChange={(key) => {
                  setTeamId(String(key));
                  setPageNumber(1);
                }}
              />
            ) : null}
            <Select
              className="wfm-filter-select"
              label={t('rta.filter.state.label')}
              options={stateOptions}
              selectedKey={stateFilter}
              onSelectionChange={(key) => {
                setStateFilter(String(key) as BoardStateFilter);
                setPageNumber(1);
              }}
            />
            <p className="wfm-muted wfm-live">
              {board?.computedAt
                ? t('rta.updatedAt', { time: clock(board.computedAt) })
                : poll.loaded
                  ? t('rta.notTicked')
                  : ''}
            </p>
          </div>
          {poll.error && poll.data ? (
            <section role="alert" className="wfm-alert">
              <p>{t('rta.stoppedAt', { time: clock(poll.okAt) })}</p>
              <Button onPress={refresh}>{t('retry')}</Button>
            </section>
          ) : null}
          {poll.error && !poll.data ? (
            <LoadAlert error={poll.error} onRetry={refresh} onSignIn={onSignIn} />
          ) : null}
          {!poll.loaded ? (
            <>
              <ul className="wfm-cards" aria-hidden="true">
                {Array.from({ length: 5 }, (_, index) => (
                  <li key={index} className="wfm-card">
                    <span className="wfm-skeleton-row" />
                  </li>
                ))}
              </ul>
              <ListSkeleton label={t('loading')} rows={8} />
            </>
          ) : null}
          {board ? (
            <>
              <ul
                className="wfm-cards"
                aria-label={t('rta.summary.title')}
                data-stale={poll.stale || undefined}
              >
                <SummaryCard label={t('rta.summary.total')} value={board.summary.total} />
                <SummaryCard label={t('rta.summary.in')} value={board.summary.inAdherence} />
                <SummaryCard
                  label={t('rta.summary.out')}
                  value={board.summary.outOfAdherence}
                  tone={board.summary.outOfAdherence > 0 ? 'critical' : undefined}
                />
                <SummaryCard label={t('rta.summary.off')} value={board.summary.offSchedule} />
                <SummaryCard
                  label={t('rta.summary.alerts')}
                  value={board.summary.openAlerts}
                  tone={board.summary.openAlerts > 0 ? 'critical' : undefined}
                />
              </ul>
              {board.rows.length === 0 ? (
                <p className="wfm-empty">
                  {t('rta.empty')} <a href={viewHref('wfm-schedules')}>{t('rta.emptyLink')}</a>
                </p>
              ) : filtered.length === 0 ? (
                <p className="wfm-empty">{t('rta.noMatch')}</p>
              ) : (
                <section className="wfm-section" aria-labelledby="wfm-rta-board">
                  <h2 id="wfm-rta-board">{t('rta.boardTitle')}</h2>
                  <div className="wfm-scroll" data-stale={poll.stale || undefined}>
                    <Table aria-label={t('rta.boardTitle')}>
                      <TableHeader>
                        <Column isRowHeader>{t('rta.col.person')}</Column>
                        <Column>{t('rta.col.state')}</Column>
                        <Column>{t('rta.col.scheduled')}</Column>
                        <Column>{t('rta.col.out')}</Column>
                        <Column>{t('rta.col.today')}</Column>
                        <Column>{t('rta.col.shift')}</Column>
                        <Column>{t('rta.col.details')}</Column>
                      </TableHeader>
                      <TableBody>
                        {page.rows.map((row) => {
                          const out = liveOutSec(row, now);
                          const band = settings ? pctBand(row.adherencePctToday, settings) : 'none';
                          return (
                            <Row key={row.userId} id={row.userId}>
                              <Cell>
                                <span className="wfm-wrap">{row.userName}</span>
                              </Cell>
                              <Cell>
                                <span className="wfm-wrap">
                                  {stateName(row.state)}
                                  {row.reasonLabel ? (
                                    <span className="wfm-muted">
                                      {' '}
                                      ({reasonName(row.reasonLabel, locale)})
                                    </span>
                                  ) : null}
                                </span>
                              </Cell>
                              <Cell>{activityName(row.scheduledActivity)}</Cell>
                              <Cell>
                                {isOffSchedule(row) ? (
                                  <Badge tone="neutral">{t('rta.offSchedule')}</Badge>
                                ) : row.inAdherence ? (
                                  <Badge tone="success">{t('rta.inAdherence')}</Badge>
                                ) : (
                                  <span className="wfm-num wfm-out" data-out>
                                    {outDurationText(out)}
                                    <span className="wfm-low"> · {t('rta.outLabel')}</span>
                                  </span>
                                )}
                              </Cell>
                              <Cell>
                                <span className="wfm-num" data-band={band}>
                                  {row.adherencePctToday === null
                                    ? '—'
                                    : t('adherence.pct', { value: row.adherencePctToday })}
                                  {band !== 'none' ? (
                                    <span className="wfm-low"> · {t(`rta.band.${band}`)}</span>
                                  ) : null}
                                </span>
                              </Cell>
                              <Cell>
                                <span className="wfm-nowrap">
                                  {row.shift
                                    ? t('adherence.window', {
                                        from: hm(row.shift.startUtc),
                                        to: hm(row.shift.endUtc),
                                      })
                                    : '—'}
                                </span>
                              </Cell>
                              <Cell>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-label={t('rta.openDetails', { name: row.userName })}
                                  onPress={() => setOpened(row)}
                                >
                                  {t('rta.details')}
                                </Button>
                              </Cell>
                            </Row>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                  <div className="wfm-pager">
                    <p className="wfm-muted">
                      {t('rta.count', { count: filtered.length })}
                      {settings
                        ? ` · ${t('rta.bandHint', { goodPct: settings.goodPct, fairPct: settings.fairPct })}`
                        : ''}
                    </p>
                    {page.pages > 1 ? (
                      <nav className="wfm-pager-nav" aria-label={t('rta.pager')}>
                        <Button
                          size="sm"
                          isDisabled={page.page <= 1}
                          onPress={() => setPageNumber(page.page - 1)}
                        >
                          {t('rta.prev')}
                        </Button>
                        <span className="wfm-num">
                          {t('rta.page', { page: page.page, pages: page.pages })}
                        </span>
                        <Button
                          size="sm"
                          isDisabled={page.page >= page.pages}
                          onPress={() => setPageNumber(page.page + 1)}
                        >
                          {t('rta.next')}
                        </Button>
                      </nav>
                    ) : null}
                  </div>
                </section>
              )}
              <section className="wfm-section" aria-labelledby="wfm-rta-alerts">
                <h2 id="wfm-rta-alerts" ref={alertsHeading} tabIndex={-1}>
                  {t('rta.alerts.title')}
                </h2>
                {poll.data && poll.data.alerts.length === 0 ? (
                  <p className="wfm-muted">{t('rta.alerts.empty')}</p>
                ) : (
                  <ul className="wfm-problems wfm-alerts">
                    {(poll.data?.alerts ?? []).map((alert) => (
                      <li key={alert.id}>
                        <strong>{alert.userName}</strong>
                        <span>
                          {t('rta.alerts.line', {
                            since: clock(alert.outSince),
                            expected: activityName(alert.expectedActivity),
                            actual: stateName(alert.actualState),
                          })}
                        </span>
                        <Button
                          size="sm"
                          isDisabled={acking === alert.id}
                          aria-label={t('rta.alerts.acknowledgeFor', { name: alert.userName })}
                          onPress={() => acknowledge(alert)}
                        >
                          {t('rta.alerts.acknowledge')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : null}
        </>
      )}
      {opened ? (
        <PersonDialog
          api={api}
          row={opened}
          settings={settings}
          now={now}
          onClose={() => {
            setOpened(null);
            refresh();
          }}
        />
      ) : null}
    </main>
  );
}

function SummaryCard({ label, value, tone }: { label: string; value: number; tone?: 'critical' }) {
  return (
    <li className="wfm-card" data-tone={tone}>
      <span className="wfm-card-value wfm-num">{value}</span>
      <span className="wfm-card-label">{label}</span>
    </li>
  );
}

// ───────────────────────────── one person: the day, the exceptions ─────────────────────────────

function PersonDialog({
  api,
  row,
  settings,
  now,
  onClose,
}: {
  api: WfmApi;
  row: BoardRow;
  settings?: { goodPct: number; fairPct: number };
  now: number;
  onClose(): void;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const date = row.shift?.dateLocal ?? todayLocal();
  const [timeline, reload] = useLoad(
    () => api.rtaTimeline(row.userId, date),
    `rta-timeline:${row.userId}:${date}`,
  );
  const [activities] = useLoad(() => api.activityTypes(), 'rta-activities');
  const view = timeline.data;
  const customColors = useMemo(
    () => new Map((activities.data?.items ?? []).map((item) => [item.code, item.color])),
    [activities.data],
  );
  const zone = view?.timezone ?? undefined;
  const hm = (iso: string) =>
    new Date(iso).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(zone ? { timeZone: zone } : {}),
    });
  const activityName = (code: string) =>
    (BUILT_IN_ACTIVITIES as readonly string[]).includes(code)
      ? t(`activity.${code as (typeof BUILT_IN_ACTIVITIES)[number]}`)
      : code;
  const stateName = (state: string | null) =>
    state === null
      ? t('adherence.state.NONE')
      : (STATES as readonly string[]).includes(state)
        ? t(`adherence.state.${state as (typeof STATES)[number]}`)
        : t('rta.unknownState');
  const band = settings ? pctBand(row.adherencePctToday, settings) : 'none';
  const out = liveOutSec(row, now);
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t('rta.person.title', { name: row.userName })}
      className="wfm-dialog-wide"
      footer={(close) => <Button onPress={close}>{t('rta.person.close')}</Button>}
    >
      <div className="wfm-form">
        <p className="wfm-muted">
          {t('rta.person.summary', {
            state: stateName(row.state),
            out:
              isOffSchedule(row) || row.inAdherence ? t('rta.person.notOut') : outDurationText(out),
            pct:
              row.adherencePctToday === null
                ? '—'
                : `${t('adherence.pct', { value: row.adherencePctToday })}${band !== 'none' ? ` · ${t(`rta.band.${band}`)}` : ''}`,
          })}
        </p>
        {timeline.status === 'failed' ? (
          <LoadAlert error={timeline.error} onRetry={reload} />
        ) : null}
        {timeline.status === 'loading' && !view ? (
          <ListSkeleton label={t('loading')} rows={3} />
        ) : null}
        {view ? (
          <>
            <TimelineBars
              view={view}
              now={now}
              customColors={customColors}
              hm={hm}
              activityName={activityName}
              stateName={stateName}
            />
            <ExceptionsPanel
              api={api}
              view={view}
              hm={hm}
              activityName={activityName}
              stateName={stateName}
              onChanged={reload}
            />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

interface BarSegment {
  key: string;
  label: string;
  startUtc: string;
  endUtc: string;
  color: string;
  /** the stretch is out of adherence and not excused */
  out?: boolean;
}

/** a segment this wide (percent of the day) has room for its own name */
const LABEL_MIN_WIDTH = 9;

function TimelineBars({
  view,
  now,
  customColors,
  hm,
  activityName,
  stateName,
}: {
  view: TimelineView;
  now: number;
  customColors: ReadonlyMap<string, string | null>;
  hm(iso: string): string;
  activityName(code: string): string;
  stateName(state: string | null): string;
}) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const window = timelineWindow(view, now);
  if (!window) return <p className="wfm-empty">{t('rta.person.noDay')}</p>;
  const ticks = hourTicks(window.startMs, window.endMs);
  const workColor = activityColor('WORK', customColors);
  // the shift itself is a WORK stretch; the activities inside it are drawn over it
  const shiftSegments: BarSegment[] = view.shifts.flatMap((shift) => [
    {
      key: `${shift.instanceId}|shift`,
      label: t('rta.person.shiftLine', { code: shift.templateCode }),
      startUtc: shift.startUtc,
      endUtc: shift.endUtc,
      color: workColor,
    },
    ...shift.segments.map((segment) => ({
      key: `${shift.instanceId}|${segment.startUtc}`,
      label: activityName(segment.activity),
      startUtc: segment.startUtc,
      endUtc: segment.endUtc,
      color: activityColor(segment.activity, customColors),
    })),
  ]);
  const openExceptions = view.exceptions.filter((item) => item.status !== 'EXCUSED');
  const stateSegments: BarSegment[] = view.states.map((span) => {
    const endUtc = span.endUtc ?? new Date(now).toISOString();
    const out = openExceptions.some(
      (item) =>
        Date.parse(item.startUtc) < Date.parse(endUtc) &&
        Date.parse(item.endUtc) > Date.parse(span.startUtc),
    );
    return {
      key: `${span.startUtc}|${span.state}`,
      label: `${stateName(span.state)}${span.reasonLabel ? ` (${reasonName(span.reasonLabel, locale)})` : ''}`,
      startUtc: span.startUtc,
      endUtc,
      color: stateColor(span.state),
      out,
    };
  });
  const legendOf = (segments: BarSegment[]) => {
    const seen = new Map<string, string>();
    for (const segment of segments) seen.set(segment.label, segment.color);
    return [...seen];
  };
  const bar = (caption: string, segments: BarSegment[]) => (
    <div className="wfm-timeline-row">
      <span className="wfm-timeline-caption">{caption}</span>
      <div>
        <div className="wfm-bar" role="img" aria-label={caption}>
          {segments.map((segment) => {
            const geometry = barGeometry(
              { startMs: Date.parse(segment.startUtc), endMs: Date.parse(segment.endUtc) },
              window.startMs,
              window.endMs,
            );
            if (!geometry) return null;
            return (
              <span
                key={segment.key}
                className="wfm-bar-seg"
                data-out={segment.out || undefined}
                title={`${segment.label} ${hm(segment.startUtc)}–${hm(segment.endUtc)}`}
                style={{
                  insetInlineStart: `${geometry.left}%`,
                  inlineSize: `${geometry.width}%`,
                  backgroundColor: segment.color,
                }}
              >
                {geometry.width >= LABEL_MIN_WIDTH ? (
                  <span className="wfm-bar-label">{segment.label}</span>
                ) : null}
              </span>
            );
          })}
        </div>
        <ul className="wfm-key">
          {legendOf(segments).map(([label, color]) => (
            <li key={label}>
              <span className="wfm-swatch" style={{ background: color }} aria-hidden="true" />
              {label}
            </li>
          ))}
          {segments.some((segment) => segment.out) ? (
            <li>
              <span className="wfm-swatch wfm-swatch-out" aria-hidden="true" />
              {t('rta.person.outMark')}
            </li>
          ) : null}
        </ul>
      </div>
    </div>
  );
  const text = (segments: BarSegment[]) => (
    <ul className="wfm-legend wfm-timeline-list">
      {segments.map((segment) => (
        <li key={segment.key}>
          <span className="wfm-swatch" style={{ background: segment.color }} aria-hidden="true" />
          <span>
            {t('adherence.window', { from: hm(segment.startUtc), to: hm(segment.endUtc) })}{' '}
            {segment.label}
            {segment.out ? ` · ${t('rta.person.outMark')}` : ''}
          </span>
        </li>
      ))}
    </ul>
  );
  return (
    <section className="wfm-section" aria-labelledby="wfm-rta-timeline">
      <h2 id="wfm-rta-timeline">{t('rta.person.timeline')}</h2>
      <div className="wfm-timeline">
        {bar(t('rta.person.planned'), shiftSegments)}
        {bar(t('rta.person.actual'), stateSegments)}
        <div className="wfm-timeline-row">
          <span />
          <div className="wfm-timeline-axis" aria-hidden="true">
            {ticks.map((at) => (
              <span
                key={at}
                style={{
                  insetInlineStart: `${((at - window.startMs) / (window.endMs - window.startMs)) * 100}%`,
                }}
              >
                {hm(new Date(at).toISOString())}
              </span>
            ))}
          </div>
        </div>
      </div>
      <details open>
        <summary>{t('rta.person.asText')}</summary>
        <h3 className="wfm-subhead">{t('rta.person.planned')}</h3>
        {shiftSegments.length ? text(shiftSegments) : <p className="wfm-muted">—</p>}
        <h3 className="wfm-subhead">{t('rta.person.actual')}</h3>
        {stateSegments.length ? text(stateSegments) : <p className="wfm-muted">—</p>}
      </details>
    </section>
  );
}

const DECISIONS: readonly ExceptionStatus[] = ['EXCUSED', 'CONFIRMED', 'OPEN'];

function ExceptionsPanel({
  api,
  view,
  hm,
  activityName,
  stateName,
  onChanged,
}: {
  api: WfmApi;
  view: TimelineView;
  hm(iso: string): string;
  activityName(code: string): string;
  stateName(state: string | null): string;
  onChanged(): void;
}) {
  const { t } = useTranslation('wfm');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  // the form starts on the day's own shift, in the site's time
  const [adding, setAdding] = useState(() => {
    const first = view.shifts[0];
    const local = (iso: string | undefined, fallback: string) =>
      iso
        ? new Intl.DateTimeFormat('sv-SE', {
            timeZone: view.timezone ?? 'UTC',
            dateStyle: 'short',
            timeStyle: 'short',
          })
            .format(new Date(iso))
            .replace(' ', 'T')
        : `${view.dateLocal}T${fallback}`;
    return {
      start: local(first?.startUtc, '00:00'),
      end: local(first?.endUtc, '23:59'),
      reason: '',
    };
  });
  const formRef = useRef<HTMLFormElement>(null);
  const [addError, setAddError] = useState<{ field?: string; message: string }>();
  const [saving, setSaving] = useState(false);
  // a refused form puts the keyboard on the first field it points at
  useEffect(() => {
    if (addError) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [addError]);

  const decide = (item: ExceptionView, status: ExceptionStatus) => {
    setBusy(`${item.id}|${status}`);
    setError(undefined);
    api
      .decideException(item.id, { status, ...(reason.trim() ? { reason: reason.trim() } : {}) })
      .then(
        () => {
          setBusy(null);
          toast(t('rta.exceptions.decided', { status: t(`rta.exceptions.status.${status}`) }));
          onChanged();
        },
        (failure: unknown) => {
          setBusy(null);
          setError(t(`errors.${wfmErrorKey(failure).key}`));
        },
      );
  };

  const add = () => {
    setAddError(undefined);
    const startUtc = zonedToUtcIso(adding.start, view.timezone);
    const endUtc = zonedToUtcIso(adding.end, view.timezone);
    if (!startUtc) return setAddError({ field: 'start', message: t('rta.exceptions.invalidTime') });
    if (!endUtc || Date.parse(endUtc) <= Date.parse(startUtc))
      return setAddError({ field: 'end', message: t('rta.exceptions.invalidRange') });
    if (!adding.reason.trim())
      return setAddError({ field: 'reason', message: t('rta.exceptions.reasonRequired') });
    setSaving(true);
    api
      .createException({ userId: view.userId, startUtc, endUtc, reason: adding.reason.trim() })
      .then(
        () => {
          setSaving(false);
          setAdding({ start: '', end: '', reason: '' });
          toast(t('rta.exceptions.added'));
          onChanged();
        },
        (failure: unknown) => {
          setSaving(false);
          setAddError({ message: t(`errors.${wfmErrorKey(failure).key}`) });
        },
      );
  };

  return (
    <section className="wfm-section" aria-labelledby="wfm-rta-exceptions">
      <h2 id="wfm-rta-exceptions">{t('rta.exceptions.title')}</h2>
      {view.exceptions.length === 0 ? (
        <p className="wfm-muted">{t('rta.exceptions.empty')}</p>
      ) : (
        <>
          <TextField
            label={t('rta.exceptions.reason')}
            description={t('rta.exceptions.reasonHint')}
            value={reason}
            maxLength={500}
            onChange={setReason}
          />
          <ul className="wfm-problems wfm-exceptions">
            {view.exceptions.map((item) => (
              <li key={item.id}>
                <strong>
                  {t('adherence.window', { from: hm(item.startUtc), to: hm(item.endUtc) })}
                  {' · '}
                  <Badge
                    tone={
                      item.status === 'EXCUSED'
                        ? 'info'
                        : item.status === 'CONFIRMED'
                          ? 'critical'
                          : 'attention'
                    }
                  >
                    {t(`rta.exceptions.status.${item.status}`)}
                  </Badge>
                </strong>
                <span>
                  {t('adherence.expectedActual', {
                    expected: activityName(item.expectedActivity),
                    actual: stateName(item.actualState),
                  })}
                  {item.source === 'MANUAL' ? ` · ${t('rta.exceptions.manual')}` : ''}
                </span>
                {item.reason ? (
                  <span className="wfm-muted">
                    {t('rta.exceptions.reasonLine', {
                      reason: item.reason,
                      by: item.decidedByName ?? '—',
                    })}
                  </span>
                ) : null}
                <span className="wfm-chips">
                  {DECISIONS.map((decision) => (
                    <Button
                      key={decision}
                      size="sm"
                      variant="secondary"
                      isDisabled={busy !== null || item.status === decision}
                      onPress={() => decide(item, decision)}
                    >
                      {t(`rta.exceptions.action.${decision}`)}
                    </Button>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {error ? (
        <p role="alert" className="wfm-error">
          {error}
        </p>
      ) : null}
      <form
        ref={formRef}
        className="wfm-fieldset wfm-exception-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <h3 className="wfm-subhead">{t('rta.exceptions.addTitle')}</h3>
        <p className="wfm-muted">{t('rta.exceptions.addHint', { zone: view.timezone ?? 'UTC' })}</p>
        <div className="wfm-form-grid">
          <TextField
            label={t('rta.exceptions.start')}
            type="datetime-local"
            value={adding.start}
            isInvalid={addError?.field === 'start'}
            errorMessage={addError?.field === 'start' ? addError.message : undefined}
            onChange={(start) => setAdding({ ...adding, start })}
          />
          <TextField
            label={t('rta.exceptions.end')}
            type="datetime-local"
            value={adding.end}
            isInvalid={addError?.field === 'end'}
            errorMessage={addError?.field === 'end' ? addError.message : undefined}
            onChange={(end) => setAdding({ ...adding, end })}
          />
        </div>
        <TextField
          label={t('rta.exceptions.reasonRequiredLabel')}
          value={adding.reason}
          maxLength={500}
          isInvalid={addError?.field === 'reason'}
          errorMessage={addError?.field === 'reason' ? addError.message : undefined}
          onChange={(value) => setAdding({ ...adding, reason: value })}
        />
        {addError && !addError.field ? (
          <p role="alert" className="wfm-error">
            {addError.message}
          </p>
        ) : null}
        <div>
          <Button type="submit" variant="primary" isDisabled={saving}>
            {t('rta.exceptions.add')}
          </Button>
        </div>
      </form>
    </section>
  );
}
