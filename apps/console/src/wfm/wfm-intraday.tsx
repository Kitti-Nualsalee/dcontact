/**
 * #1278 "Volume and staffing today" for a Supervisor, a planner or an Admin: what arrived against the forecast in use,
 * the rest of the day at today's pace, and the stretches ahead that are short of people or have some to spare. The
 * page advises and never changes a schedule. It reads again every minute and keeps the last numbers when that fails.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import { Button, Select } from '@d-contact/ui-react';
import { LoadAlert, useLoad } from '@d-contact/agent-pages/wfm';
import {
  WfmApiError,
  ahtText,
  differencePct,
  leadingChannel,
  measuredBehind,
  minuteLabel,
  shownRange,
  type ForecastChannel,
  type IntradayChannel,
  type IntradayGap,
  type IntradayStaffing,
  type IntradayView,
  type WfmApi,
} from '@d-contact/agent-pages/wfm/model';
import { useShellTokens } from '../shell/tokens.js';
import { niceStep, useFormat } from './forecast-format.js';
import '@d-contact/agent-pages/wfm.css';

const POLL_MS = 60_000;
const INTERVAL_MIN = 15;

/** a link to another Console view that keeps the tenant in the address */
function viewHref(view: string): string {
  const url = new URL(window.location.href);
  const tenant = url.searchParams.get('tenant');
  return `${url.pathname}?${new URLSearchParams({ ...(tenant ? { tenant } : {}), view })}`;
}

const BUILT_IN_ACTIVITIES = ['WORK', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'OFFLINE'] as const;

interface PollState {
  groupId?: string;
  data?: IntradayView;
  error?: unknown;
}

/** today of one group, read again every minute while the page is visible */
function useIntraday(api: WfmApi, groupId: string | undefined) {
  const [state, setState] = useState<PollState>({});
  const pollRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!groupId) return undefined;
    let active = true;
    let inflight = false;
    const poll = () => {
      if (inflight) return;
      inflight = true;
      api
        .intraday(groupId)
        .then(
          (data) => {
            if (active) setState({ groupId, data });
          },
          (error: unknown) => {
            if (active)
              setState((current) =>
                current.groupId === groupId ? { ...current, error } : { groupId, error },
              );
          },
        )
        .finally(() => {
          inflight = false;
        });
    };
    pollRef.current = poll;
    poll();
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    const timer = setInterval(onVisible, POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, groupId]);
  const refresh = useCallback(() => pollRef.current(), []);
  // the numbers of the group chosen before are not this one's
  return [state.groupId === groupId ? state : {}, refresh] as const;
}

export function WfmIntradayPage({ api, onSignIn }: { api: WfmApi; onSignIn?: () => void }) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const ready = useShellTokens();
  const [groups, reloadGroups] = useLoad(() => api.intradayGroups(), 'intraday-groups');
  const [chosen, setChosen] = useState<string>();
  const [channel, setChannel] = useState<ForecastChannel>();
  const items = groups.data?.items ?? [];
  const group = items.find((item) => item.id === chosen) ?? items[0];
  const [poll, refresh] = useIntraday(api, group?.id);
  useEffect(() => {
    // the group was closed, or the last of the team left it: read again which groups there are
    if (poll.error instanceof WfmApiError && poll.error.status === 404) reloadGroups();
  }, [poll.error, reloadGroups]);
  // the retry button goes away when the retry works: keyboard focus moves to the page, not to nowhere
  const heading = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);
  const retry = () => {
    retried.current = true;
    refresh();
  };
  useEffect(() => {
    if (poll.error || !poll.data || !retried.current) return;
    retried.current = false;
    if (document.activeElement === document.body) heading.current?.focus();
  }, [poll]);
  if (!ready) return null;

  const view = poll.data;
  const clock = (iso: string | number) =>
    new Date(iso).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(group ? { timeZone: group.timezone } : {}),
    });
  const forbidden = [groups.status === 'failed' ? groups.error : undefined, poll.error].some(
    (error) => error instanceof WfmApiError && error.status === 403,
  );
  const shown =
    view?.channels.find((item) => item.channel === channel) ??
    view?.channels.find((item) => item.channel === leadingChannel(view.channels));
  return (
    <main className="wfm-root">
      <header className="wfm-head">
        <h1 ref={heading} tabIndex={-1}>
          {t('intraday.title')}
        </h1>
        <p className="wfm-muted">{t('intraday.scope')}</p>
      </header>
      {forbidden ? (
        <section role="alert" className="wfm-alert">
          <p>{t('intraday.forbidden')}</p>
        </section>
      ) : groups.status === 'failed' && !groups.data ? (
        <LoadAlert error={groups.error} onRetry={reloadGroups} onSignIn={onSignIn} />
      ) : groups.data && !group ? (
        <p className="wfm-empty">{t('intraday.noGroups')}</p>
      ) : (
        <>
          <div className="wfm-toolbar wfm-toolbar-start">
            {group ? (
              <Select
                className="wfm-filter-select"
                label={t('rta.filter.group')}
                options={items.map((item) => ({ id: item.id, label: item.name }))}
                selectedKey={group.id}
                onSelectionChange={(key) => setChosen(String(key))}
              />
            ) : (
              <div className="wfm-filter-select" aria-hidden="true" />
            )}
            {view && shown && view.channels.length > 1 ? (
              <Select
                className="wfm-filter-select"
                label={t('forecasts.volume.channel')}
                options={view.channels.map((item) => ({
                  id: item.channel,
                  label: t(`forecasts.channel.${item.channel}`),
                }))}
                selectedKey={shown.channel}
                onSelectionChange={(key) => setChannel(key as ForecastChannel)}
              />
            ) : null}
            {view ? (
              <p className="wfm-muted wfm-live">
                {view.measuredThrough
                  ? t('intraday.updated', {
                      now: clock(view.serverTime),
                      through: clock(view.measuredThrough),
                    })
                  : t('rta.updatedAt', { time: clock(view.serverTime) })}
              </p>
            ) : null}
          </div>
          {poll.error && view ? (
            <section role="alert" className="wfm-alert">
              <p>{t('intraday.stopped', { time: clock(view.serverTime) })}</p>
              {poll.error instanceof WfmApiError && poll.error.status === 401 && onSignIn ? (
                <Button onPress={onSignIn}>{t('signIn')}</Button>
              ) : null}
              <Button onPress={retry}>{t('retry')}</Button>
            </section>
          ) : null}
          {poll.error && !view ? (
            <LoadAlert error={poll.error} onRetry={retry} onSignIn={onSignIn} />
          ) : null}
          {!view && !poll.error ? <IntradaySkeleton /> : null}
          {view ? <Notes view={view} clock={clock} /> : null}
          {view && !shown ? (
            <p className="wfm-empty">
              {t('intraday.noForecast')}{' '}
              {view.canPlan ? (
                <a href={viewHref('wfm-forecasts')}>{t('intraday.noForecastLink')}</a>
              ) : null}
            </p>
          ) : null}
          {view && shown ? <Today view={view} shown={shown} clock={clock} /> : null}
        </>
      )}
    </main>
  );
}

function IntradaySkeleton() {
  const { t } = useTranslation('wfm');
  return (
    <div role="status" aria-label={t('loading')}>
      <ul className="wfm-cards" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((card) => (
          <li key={card} className="wfm-card wfm-intraday-card-loading">
            <span className="wfm-skeleton-row" />
          </li>
        ))}
      </ul>
      <div className="wfm-intraday" aria-hidden="true">
        <div className="wfm-form">
          {[0, 1].map((chart) => (
            <div key={chart} className="wfm-card wfm-intraday-chart-loading">
              <span className="wfm-skeleton-row" />
            </div>
          ))}
        </div>
        <div className="wfm-card wfm-intraday-chart-loading">
          <span className="wfm-skeleton-row" />
        </div>
      </div>
    </div>
  );
}

type Clock = (iso: string | number) => string;

/** what the numbers below leave out, said before anyone acts on them */
function Notes({ view, clock }: { view: IntradayView; clock: Clock }) {
  const { t } = useTranslation('wfm');
  const { locale } = useLocale();
  const notes: string[] = [];
  if (!view.measuredThrough) notes.push(t('intraday.note.notMeasured'));
  else if (measuredBehind(view))
    notes.push(t('intraday.note.behind', { time: clock(view.measuredThrough) }));
  if (view.channels.length && view.withShift === 0) notes.push(t('intraday.note.noShifts'));
  if (view.channels.length && view.channelsWithoutForecast.length)
    notes.push(
      t('intraday.note.noForecast', {
        channels: new Intl.ListFormat(locale).format(
          view.channelsWithoutForecast.map((item) => t(`forecasts.channel.${item}`)),
        ),
      }),
    );
  return notes.length ? (
    <ul className="wfm-notes">
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  ) : null;
}

function Today({
  view,
  shown,
  clock,
}: {
  view: IntradayView;
  shown: IntradayChannel;
  clock: Clock;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const channel = t(`forecasts.channel.${shown.channel}`);
  const [from, to] = shownRange(view);
  const current = view.staffing.find((slot) => slot.phase === 'NOW');
  const pct = differencePct({ actual: shown.actual, forecast: shown.forecastSoFar });
  const dayPct = differencePct({ actual: shown.expectedDay, forecast: shown.forecastDay });
  const signedPct = (value: number) => t('intraday.card.difference', { pct: format.signed(value) });
  const measured = shown.intervals.some((slot) => slot.actual !== null);
  const belowSl = shown.actualSlPct !== null && shown.actualSlPct < shown.slTargetPct;
  return (
    <>
      <ul className="wfm-cards" aria-label={t('intraday.card.title')}>
        <li className="wfm-card">
          <span className="wfm-card-label">{t('intraday.card.volume', { channel })}</span>
          <span className="wfm-card-value">{measured ? format.whole(shown.actual) : '—'}</span>
          <span className="wfm-muted">
            {t('intraday.card.forecast', { value: format.whole(shown.forecastSoFar) })}
            {measured && pct !== null ? ` · ${signedPct(pct)}` : ''}
          </span>
        </li>
        <li className="wfm-card">
          <span className="wfm-card-label">{t('intraday.card.day', { channel })}</span>
          <span className="wfm-card-value">{format.whole(shown.expectedDay)}</span>
          <span className="wfm-muted">
            {t('intraday.card.forecast', { value: format.whole(shown.forecastDay) })}
            {dayPct !== null ? ` · ${signedPct(dayPct)}` : ''}
          </span>
        </li>
        <li className="wfm-card">
          <span className="wfm-card-label">{t('intraday.card.aht')}</span>
          <span className="wfm-card-value">
            {shown.actualAhtSec === null ? '—' : ahtText(shown.actualAhtSec)}
          </span>
          <span className="wfm-muted">
            {t('intraday.card.forecast', {
              value: shown.forecastAhtSec === null ? '—' : ahtText(shown.forecastAhtSec),
            })}
          </span>
        </li>
        <li className="wfm-card" data-tone={belowSl ? 'critical' : undefined}>
          <span className="wfm-card-label">{t('intraday.card.sl')}</span>
          <span className="wfm-card-value">
            {shown.actualSlPct === null
              ? '—'
              : t('forecasts.report.pct', { pct: format.number(shown.actualSlPct) })}
          </span>
          <span className="wfm-muted">
            {t(belowSl ? 'intraday.card.slBelow' : 'intraday.card.slTarget', {
              pct: shown.slTargetPct,
            })}
          </span>
        </li>
        <li className="wfm-card" data-tone={current && current.net < 0 ? 'critical' : undefined}>
          <span className="wfm-card-label">{t('intraday.card.people')}</span>
          <span className="wfm-card-value">{t('intraday.people', { count: view.onFloorNow })}</span>
          <span className="wfm-muted">
            {t('intraday.card.required', { count: current?.required ?? 0 })}
            {current && current.net < 0
              ? ` · ${t('intraday.gap.short', { count: -current.net })}`
              : ''}
          </span>
        </li>
      </ul>
      <div className="wfm-intraday">
        <div className="wfm-form">
          <section className="wfm-card wfm-intraday-card">
            <h2 className="wfm-subhead">{t('intraday.volume.title', { channel })}</h2>
            <VolumeChart
              shown={shown}
              slots={view.staffing}
              from={from}
              to={to}
              channel={channel}
            />
          </section>
          <section className="wfm-card wfm-intraday-card">
            <h2 className="wfm-subhead">{t('intraday.staffing.title')}</h2>
            <p className="wfm-muted">{t('intraday.staffing.hint')}</p>
            <StaffingChart slots={view.staffing} from={from} to={to} />
          </section>
        </div>
        <Gaps view={view} clock={clock} />
      </div>
      <IntervalTable view={view} shown={shown} from={from} to={to} channel={channel} />
    </>
  );
}

// ───────────────────────────── what is ahead ─────────────────────────────

const GAPS_SHOWN = 5;

function Gaps({ view, clock }: { view: IntradayView; clock: Clock }) {
  const { t } = useTranslation('wfm');
  const short = view.gaps.filter((gap) => gap.kind === 'SHORT');
  const over = view.gaps.filter((gap) => gap.kind === 'OVER');
  return (
    <div className="wfm-side wfm-intraday-side">
      <section className="wfm-card wfm-intraday-card" aria-labelledby="wfm-intraday-short">
        <h2 id="wfm-intraday-short" className="wfm-subhead">
          {t('intraday.gap.shortTitle')}
        </h2>
        {short.length ? (
          <>
            <p className="wfm-muted">{t('intraday.gap.order')}</p>
            <ul className="wfm-problems">
              {short.slice(0, GAPS_SHOWN).map((gap) => (
                <ShortGap
                  key={gap.startUtc}
                  gap={gap}
                  clock={clock}
                  now={Date.parse(gap.startUtc) <= Date.parse(view.serverTime)}
                />
              ))}
            </ul>
            {short.length > GAPS_SHOWN ? (
              <p className="wfm-muted">
                {t('intraday.gap.more', { count: short.length - GAPS_SHOWN })}
              </p>
            ) : null}
          </>
        ) : (
          <p className="wfm-muted">{t('intraday.gap.shortNone')}</p>
        )}
      </section>
      <section className="wfm-card wfm-intraday-card" aria-labelledby="wfm-intraday-over">
        <h2 id="wfm-intraday-over" className="wfm-subhead">
          {t('intraday.gap.overTitle')}
        </h2>
        {over.length ? (
          <ul className="wfm-checks">
            {over.slice(0, GAPS_SHOWN).map((gap) => (
              <li key={gap.startUtc}>
                <strong className="wfm-num">
                  {t('forecasts.list.range', { from: clock(gap.startUtc), to: clock(gap.endUtc) })}
                </strong>
                <span>
                  {gap.netMax > gap.net
                    ? t('intraday.gap.overRange', { min: gap.net, max: gap.netMax })
                    : t('intraday.gap.over', { count: gap.net })}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="wfm-muted">{t('intraday.gap.overNone')}</p>
        )}
      </section>
      <p className="wfm-muted">{t('intraday.gap.advice')}</p>
    </div>
  );
}

const AWAY_SHOWN = 4;

function ShortGap({ gap, clock, now }: { gap: IntradayGap; clock: Clock; now: boolean }) {
  const { t } = useTranslation('wfm');
  const range = (from: string, to: string) =>
    t('forecasts.list.range', { from: clock(from), to: clock(to) });
  const activity = (code: string) =>
    (BUILT_IN_ACTIVITIES as readonly string[]).includes(code)
      ? t(`activity.${code as (typeof BUILT_IN_ACTIVITIES)[number]}`)
      : code;
  const line = (item: IntradayGap['away'][number]) => (
    <li key={`${item.userId}-${item.startUtc}`}>
      {t('intraday.gap.awayLine', {
        name: item.userName,
        activity: activity(item.activity),
        range: range(item.startUtc, item.endUtc),
      })}
    </li>
  );
  return (
    <li>
      <strong>
        <span className="wfm-num">{range(gap.startUtc, gap.endUtc)}</span>
        {' · '}
        {t('intraday.gap.short', { count: -gap.net })}
        {now ? ` · ${t('intraday.chart.now')}` : ''}
      </strong>
      {gap.away.length ? (
        <>
          <span>{t('intraday.gap.away')}</span>
          <ul className="wfm-intraday-away">{gap.away.slice(0, AWAY_SHOWN).map(line)}</ul>
          {gap.away.length > AWAY_SHOWN ? (
            <details className="wfm-more">
              <summary>
                {t('intraday.gap.awayMore', { count: gap.away.length - AWAY_SHOWN })}
              </summary>
              <ul className="wfm-intraday-away">{gap.away.slice(AWAY_SHOWN).map(line)}</ul>
            </details>
          ) : null}
        </>
      ) : (
        <span className="wfm-muted">{t('intraday.gap.awayNone')}</span>
      )}
      {gap.awayElsewhere ? (
        <span className="wfm-muted">
          {t('intraday.gap.awayElsewhere', { count: gap.awayElsewhere })}
        </span>
      ) : null}
    </li>
  );
}

// ───────────────────────────── charts ─────────────────────────────

const WIDTH = 960;
const HEIGHT = 160;

interface Scale {
  slot: number;
  y(value: number): number;
}

/** axis, hours and the line of now, shared so that the two charts stand exactly above each other */
function DayFrame({
  slots,
  from,
  to,
  max,
  label,
  caption,
  legend,
  children,
}: {
  slots: readonly IntradayStaffing[];
  from: number;
  to: number;
  max: number;
  label: string;
  caption: string;
  legend: { mark: string; text: string }[];
  children: (scale: Scale) => React.ReactNode;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const captionId = useId();
  const step = Math.max(1, niceStep(Math.max(1, max)));
  const ceiling = Math.max(step, Math.ceil(max / step) * step);
  const ticks = Array.from({ length: Math.round(ceiling / step) + 1 }, (_, index) => index * step);
  const slot = WIDTH / (to - from);
  const y = (value: number) => HEIGHT - (value / ceiling) * HEIGHT;
  const nowIndex = slots.findIndex((item) => item.phase === 'NOW');
  const hours = slots.slice(from, to).filter((_, index) => index % 4 === 0);
  const every = Math.ceil(hours.length / 12);
  return (
    <figure className="wfm-chart">
      <ul className="wfm-legend">
        {legend.map((item) => (
          <li key={item.mark} data-mark={item.mark}>
            {item.text}
          </li>
        ))}
        {nowIndex >= from && nowIndex < to ? (
          <li data-mark="now">{t('intraday.chart.now')}</li>
        ) : null}
      </ul>
      <div className="wfm-chart-plot">
        <ul className="wfm-chart-y" aria-hidden="true">
          {ticks.map((tick) => (
            <li key={tick} style={{ insetBlockEnd: `${(tick / ceiling) * 100}%` }}>
              {format.number(tick)}
            </li>
          ))}
        </ul>
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={label}
          aria-describedby={captionId}
        >
          {ticks.map((tick) => (
            <line
              key={tick}
              className="wfm-chart-grid"
              x1={0}
              x2={WIDTH}
              y1={y(tick)}
              y2={y(tick)}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {children({ slot, y })}
          {nowIndex >= from && nowIndex < to ? (
            <line
              className="wfm-chart-now"
              x1={slot * (nowIndex - from)}
              x2={slot * (nowIndex - from)}
              y1={0}
              y2={HEIGHT}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </div>
      <ol className="wfm-chart-x wfm-chart-hours" aria-hidden="true">
        {hours.map((item, index) => (
          <li key={item.intervalStart}>
            {index % every === 0 ? minuteLabel(item.minuteLocal) : ''}
          </li>
        ))}
      </ol>
      <figcaption id={captionId} className="wfm-muted">
        {caption}
      </figcaption>
    </figure>
  );
}

/** one level per interval, joined by risers: the value holds for the 15 minutes */
const steps = (values: readonly (number | null)[], { slot, y }: Scale) =>
  values
    .map((value, index) =>
      value === null
        ? ''
        : `${index > 0 && values[index - 1] !== null && values[index - 1] !== undefined ? 'L' : 'M'}${slot * index} ${y(value)}H${slot * (index + 1)}`,
    )
    .join('');

function VolumeChart({
  shown,
  slots,
  from,
  to,
  channel,
}: {
  shown: IntradayChannel;
  slots: readonly IntradayStaffing[];
  from: number;
  to: number;
  channel: string;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const rows = shown.intervals.slice(from, to);
  const max = Math.max(
    ...rows.flatMap((row) => [row.forecast, row.actual ?? 0, row.reforecast ?? 0]),
  );
  return (
    <DayFrame
      slots={slots}
      from={from}
      to={to}
      max={max}
      label={t('intraday.volume.label', {
        channel,
        actual: format.whole(shown.actual),
        forecast: format.whole(shown.forecastSoFar),
        expected: format.whole(shown.expectedDay),
      })}
      caption={t('intraday.volume.caption')}
      legend={[
        { mark: 'actual', text: t('forecasts.report.actualVolume') },
        { mark: 'ahead', text: t('intraday.volume.reforecast') },
        { mark: 'forecast', text: t('forecasts.report.forecastVolume') },
      ]}
    >
      {(scale) => (
        <>
          {rows.map((row, index) => {
            const value = row.actual ?? row.reforecast ?? 0;
            return (
              <g key={row.intervalStart}>
                <title>
                  {t(
                    row.actual === null ? 'intraday.volume.tipAhead' : 'intraday.volume.tipActual',
                    {
                      time: minuteLabel(slots[from + index]!.minuteLocal),
                      value: format.number(value),
                      forecast: format.number(row.forecast),
                    },
                  )}
                </title>
                <rect
                  className="wfm-chart-hit"
                  x={scale.slot * index}
                  y={0}
                  width={scale.slot}
                  height={HEIGHT}
                />
                <rect
                  className="wfm-chart-bar"
                  data-ahead={row.actual === null || undefined}
                  x={scale.slot * (index + 0.1)}
                  y={scale.y(value)}
                  width={scale.slot * 0.8}
                  height={HEIGHT - scale.y(value)}
                />
              </g>
            );
          })}
          <path
            className="wfm-chart-step"
            d={steps(
              rows.map((row) => row.forecast),
              scale,
            )}
            vectorEffect="non-scaling-stroke"
          />
        </>
      )}
    </DayFrame>
  );
}

function StaffingChart({
  slots,
  from,
  to,
}: {
  slots: readonly IntradayStaffing[];
  from: number;
  to: number;
}) {
  const { t } = useTranslation('wfm');
  const rows = slots.slice(from, to);
  const people = (row: IntradayStaffing) => row.onFloor ?? row.planned;
  const max = Math.max(...rows.flatMap((row) => [row.required, people(row)]));
  const shortAhead = rows.filter((row) => row.phase !== 'PAST' && row.net < 0).length;
  return (
    <DayFrame
      slots={slots}
      from={from}
      to={to}
      max={max}
      label={t('intraday.staffing.label', { count: shortAhead })}
      caption={t('intraday.staffing.caption')}
      legend={[
        { mark: 'actual', text: t('intraday.staffing.onFloor') },
        { mark: 'ahead', text: t('intraday.staffing.planned') },
        { mark: 'forecast', text: t('intraday.staffing.required') },
        { mark: 'missing', text: t('intraday.staffing.missing') },
      ]}
    >
      {(scale) => (
        <>
          {rows.map((row, index) => (
            <g key={row.intervalStart}>
              <title>
                {t(
                  row.onFloor === null ? 'intraday.staffing.tipAhead' : 'intraday.staffing.tipPast',
                  {
                    time: minuteLabel(row.minuteLocal),
                    people: people(row),
                    required: row.required,
                  },
                )}
              </title>
              <rect
                className="wfm-chart-hit"
                x={scale.slot * index}
                y={0}
                width={scale.slot}
                height={HEIGHT}
              />
              <rect
                className="wfm-chart-bar"
                data-ahead={row.onFloor === null || undefined}
                x={scale.slot * (index + 0.1)}
                y={scale.y(people(row))}
                width={scale.slot * 0.8}
                height={HEIGHT - scale.y(people(row))}
              />
              {row.net < 0 ? (
                <rect
                  className="wfm-chart-missing"
                  x={scale.slot * (index + 0.1)}
                  y={scale.y(row.required)}
                  width={scale.slot * 0.8}
                  height={scale.y(people(row)) - scale.y(row.required)}
                />
              ) : null}
            </g>
          ))}
          <path
            className="wfm-chart-step"
            d={steps(
              rows.map((row) => row.required),
              scale,
            )}
            vectorEffect="non-scaling-stroke"
          />
        </>
      )}
    </DayFrame>
  );
}

// ───────────────────────────── the same numbers in a table ─────────────────────────────

function IntervalTable({
  view,
  shown,
  from,
  to,
  channel,
}: {
  view: IntradayView;
  shown: IntradayChannel;
  from: number;
  to: number;
  channel: string;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const columns = [
    'forecast',
    'actual',
    'reforecast',
    'required',
    'planned',
    'onFloor',
    'net',
    'sl',
  ] as const;
  return (
    <details className="wfm-card wfm-more wfm-intraday-table">
      <summary>{t('intraday.table.title')}</summary>
      <div
        className="wfm-interval-scroll"
        role="region"
        aria-label={t('intraday.table.title')}
        tabIndex={0}
      >
        <table className="wfm-interval-table">
          <thead>
            <tr>
              <th scope="col">{t('intraday.table.interval')}</th>
              {columns.map((key) => (
                <th key={key} scope="col" className="wfm-num-col">
                  {t(`intraday.table.${key}`, { channel })}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.staffing.slice(from, to).map((row, index) => {
              const volume = shown.intervals[from + index]!;
              return (
                <tr key={row.intervalStart} aria-current={row.phase === 'NOW' ? 'time' : undefined}>
                  <th scope="row" className="wfm-nowrap">
                    {t('forecasts.list.range', {
                      from: minuteLabel(row.minuteLocal),
                      to: minuteLabel(row.minuteLocal + INTERVAL_MIN),
                    })}
                    {row.phase === 'NOW' ? ` · ${t('intraday.chart.now')}` : ''}
                  </th>
                  <td className="wfm-num">{format.number(volume.forecast)}</td>
                  <td className="wfm-num">
                    {volume.actual === null ? '—' : format.whole(volume.actual)}
                  </td>
                  <td className="wfm-num">
                    {volume.reforecast === null ? '—' : format.number(volume.reforecast)}
                  </td>
                  <td className="wfm-num">{row.required}</td>
                  <td className="wfm-num">{row.planned}</td>
                  <td className="wfm-num">{row.onFloor ?? '—'}</td>
                  <td className="wfm-num" data-band={row.net < 0 ? 'low' : undefined}>
                    {format.signed(row.net)}
                  </td>
                  <td className="wfm-num">
                    {row.projectedSlPct === null
                      ? '—'
                      : t('forecasts.report.pct', { pct: format.whole(row.projectedSlPct) })}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}
