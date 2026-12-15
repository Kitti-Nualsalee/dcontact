/**
 * #1222 the report "forecast against actual" (plan §8, W4): one forecast and channel over the days that have passed,
 * by day and by week. A day without measured contacts is shown as having no data and counts in no total.
 */
import { useId, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Select } from '@d-contact/ui-react';
import {
  REGULAR_MISS_DAYS,
  ahtText,
  differencePct,
  furthestDay,
  minuteLabel,
  regularMiss,
  reportForecasts,
  type AccuracyFigures,
  type ChannelAccuracy,
  type Forecast,
  type ForecastChannel,
  type PlanningGroup,
  type WfmApi,
} from '@d-contact/agent-pages/wfm/model';
import { ListSkeleton, LoadAlert, useLoad, type Loaded } from '@d-contact/agent-pages/wfm';
import { niceStep, useFormat } from './forecast-format.js';

export function AccuracyTab({
  api,
  forecasts,
  groups,
  onRetry,
  onSignIn,
}: {
  api: WfmApi;
  forecasts: Loaded<Forecast>;
  groups: PlanningGroup[];
  onRetry(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const [chosen, setChosen] = useState<string>();
  const [channel, setChannel] = useState<ForecastChannel>();
  const started = reportForecasts(
    forecasts.data?.items ?? [],
    // "has passed" is a matter of the site's clock, not the browser's
    (forecast) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: groups.find((group) => group.id === forecast.groupId)?.timezone,
      }).format(new Date()),
  );
  const selected = started.find((forecast) => forecast.id === chosen) ?? started[0];
  const [report, reload] = useLoad(
    () => (selected ? api.forecastAccuracy(selected.id) : Promise.resolve(undefined)),
    `accuracy-${selected?.id ?? ''}`,
  );
  if (!forecasts.data)
    return forecasts.status === 'failed' ? (
      <LoadAlert error={forecasts.error} onRetry={onRetry} onSignIn={onSignIn} />
    ) : (
      <ListSkeleton label={t('loading')} rows={6} />
    );
  if (!selected) return <p className="wfm-empty">{t('forecasts.report.noForecast')}</p>;
  // a report of the forecast chosen before is not this one's
  const data = report.data?.forecast.id === selected.id ? report.data : undefined;
  const shownChannel =
    channel && selected.channels.includes(channel) ? channel : selected.channels[0]!;
  const current = data?.channels.find((item) => item.channel === shownChannel);
  const groupName = groups.find((group) => group.id === selected.groupId)?.name;
  return (
    <div className="wfm-form wfm-report">
      <div className="wfm-toolbar wfm-toolbar-start">
        <Select
          className="wfm-filter-select"
          label={t('forecasts.report.forecast')}
          options={started.map((forecast) => ({ id: forecast.id, label: forecast.name }))}
          selectedKey={selected.id}
          onSelectionChange={(key) => setChosen(String(key))}
        />
        <Select
          className="wfm-filter-select"
          label={t('forecasts.volume.channel')}
          options={selected.channels.map((item) => ({
            id: item,
            label: t(`forecasts.channel.${item}`),
          }))}
          selectedKey={shownChannel}
          isDisabled={!current}
          onSelectionChange={(key) => setChannel(key as ForecastChannel)}
        />
      </div>
      <p className="wfm-muted">
        {data?.passedEnd
          ? t('forecasts.report.scope', {
              group: groupName ?? '—',
              from: format.date(data.forecast.startDate),
              to: format.date(data.passedEnd),
            })
          : t('forecasts.report.scopeAll', {
              group: groupName ?? '—',
              from: format.date(selected.startDate),
              to: format.date(selected.endDate),
            })}
      </p>
      {forecasts.status === 'failed' ? (
        <LoadAlert error={forecasts.error} onRetry={onRetry} onSignIn={onSignIn} />
      ) : null}
      {report.status === 'failed' ? (
        <LoadAlert error={report.error} onRetry={reload} onSignIn={onSignIn} />
      ) : null}
      {!data && report.status !== 'failed' ? <ReportSkeleton /> : null}
      {data && !current ? <p className="wfm-empty">{t('forecasts.report.notPassed')}</p> : null}
      {current && current.total.measuredDays === 0 ? (
        <p className="wfm-empty">{t('forecasts.report.noActual')}</p>
      ) : null}
      {current && current.total.measuredDays > 0 ? <ReportBody report={current} /> : null}
    </div>
  );
}

/** the report's own shape, so that choosing another forecast does not make the page jump */
function ReportSkeleton() {
  const { t } = useTranslation('wfm');
  return (
    <div role="status" aria-label={t('loading')} className="wfm-form">
      <ul className="wfm-cards" aria-hidden="true">
        {[0, 1, 2, 3].map((card) => (
          <li key={card} className="wfm-card wfm-report-card-loading">
            <span className="wfm-skeleton-row" />
          </li>
        ))}
      </ul>
      <div className="wfm-card wfm-report-chart-loading" aria-hidden="true">
        <span className="wfm-skeleton-row" />
      </div>
      <div className="wfm-card wfm-report-table-loading" aria-hidden="true">
        {Array.from({ length: 6 }, (_, row) => (
          <span key={row} className="wfm-skeleton-row" />
        ))}
      </div>
    </div>
  );
}

function ReportBody({ report }: { report: ChannelAccuracy }) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const { total } = report;
  const worst = furthestDay(report);
  const miss = regularMiss(report);
  const channel = t(`forecasts.channel.${report.channel}`);
  const difference = (figures: AccuracyFigures) => {
    const pct = differencePct(figures);
    return pct === null
      ? format.signed(figures.actual - figures.forecast)
      : t('forecasts.report.differenceValue', {
          count: format.signed(figures.actual - figures.forecast),
          pct: format.signed(pct),
        });
  };
  const aht = (seconds: number | null) => (seconds === null ? '—' : ahtText(seconds));
  const wape = (value: number | null) =>
    value === null ? '—' : t('forecasts.report.pct', { pct: format.number(value) });
  const figures = (row: AccuracyFigures) => (
    <>
      <td className="wfm-num">{format.whole(row.forecast)}</td>
      <td className="wfm-num">{format.whole(row.actual)}</td>
      <td className="wfm-num">{difference(row)}</td>
      <td className="wfm-num">{wape(row.wapePct)}</td>
      <td className="wfm-num">{aht(row.forecastAhtSec)}</td>
      <td className="wfm-num">{aht(row.actualAhtSec)}</td>
    </>
  );
  const heads = (first: string) => (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        {(
          [
            'forecastVolume',
            'actualVolume',
            'difference',
            'wape',
            'forecastAht',
            'actualAht',
          ] as const
        ).map((key) => (
          <th key={key} scope="col" className="wfm-num-col">
            {t(`forecasts.report.${key}`)}
          </th>
        ))}
      </tr>
    </thead>
  );
  return (
    <>
      <ul className="wfm-cards">
        <li className="wfm-card">
          <span className="wfm-card-label">{t('forecasts.report.wapeTitle')}</span>
          <span className="wfm-card-value">{wape(total.wapePct)}</span>
          <span className="wfm-muted">{t('forecasts.report.wapeHint')}</span>
        </li>
        <li className="wfm-card">
          <span className="wfm-card-label">{t('forecasts.report.ahtTitle')}</span>
          <span className="wfm-card-value">{aht(total.actualAhtSec)}</span>
          <span className="wfm-muted">
            {t('forecasts.report.ahtForecast', { aht: aht(total.forecastAhtSec) })}
          </span>
        </li>
        <li className="wfm-card">
          <span className="wfm-card-label">{t('forecasts.report.worstTitle')}</span>
          <span className="wfm-card-value">
            {worst ? format.day(worst.dateLocal) : t('forecasts.report.none')}
          </span>
          {worst ? <span className="wfm-muted">{difference(worst)}</span> : null}
        </li>
        <li className="wfm-card">
          <span className="wfm-card-label">{t('forecasts.report.hourTitle')}</span>
          <span className="wfm-card-value">
            {miss
              ? t('forecasts.list.range', {
                  from: minuteLabel(miss.hour * 60),
                  to: minuteLabel((miss.hour + 1) * 60),
                })
              : t('forecasts.report.none')}
          </span>
          <span className="wfm-muted">
            {miss
              ? t(`forecasts.report.hour.${miss.direction}`, {
                  days: miss.days,
                  all: total.measuredDays,
                })
              : total.measuredDays < REGULAR_MISS_DAYS
                ? t('forecasts.report.hourTooFew', { days: REGULAR_MISS_DAYS })
                : t('forecasts.report.hourNone')}
          </span>
        </li>
      </ul>
      {total.missingDays > 0 ? (
        <p className="wfm-muted">{t('forecasts.report.missing', { count: total.missingDays })}</p>
      ) : null}
      <section className="wfm-card">
        <h2 className="wfm-subhead">{t('forecasts.report.chartTitle', { channel })}</h2>
        <DayChart report={report} channel={channel} />
      </section>
      <section className="wfm-card">
        <h2 id="wfm-report-weeks" className="wfm-subhead">
          {t('forecasts.report.weeksTitle')}
        </h2>
        {/* focusable, so a narrow screen can be scrolled with the keyboard */}
        <div
          className="wfm-interval-scroll"
          role="region"
          aria-labelledby="wfm-report-weeks"
          tabIndex={0}
        >
          <table className="wfm-interval-table">
            {heads(t('forecasts.report.week'))}
            <tbody>
              {report.weeks.map((week) => (
                <tr key={week.startDate}>
                  <th scope="row">
                    {t('forecasts.report.weekOf', { date: format.date(week.startDate) })}
                    <span className="wfm-muted wfm-block">
                      {t('forecasts.report.measuredDays', { count: week.measuredDays })}
                    </span>
                  </th>
                  {week.measuredDays > 0 ? (
                    figures(week)
                  ) : (
                    <td colSpan={6} className="wfm-muted">
                      {t('forecasts.report.noData')}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="wfm-card">
        <h2 id="wfm-report-days" className="wfm-subhead">
          {t('forecasts.report.daysTitle')}
        </h2>
        <div
          className="wfm-interval-scroll"
          role="region"
          aria-labelledby="wfm-report-days"
          tabIndex={0}
        >
          <table className="wfm-interval-table">
            {heads(t('forecasts.volume.day'))}
            <tbody>
              {report.days.map((day) => (
                <tr key={day.dateLocal}>
                  <th scope="row">{format.day(day.dateLocal)}</th>
                  {day.measured ? (
                    figures(day)
                  ) : (
                    <>
                      <td className="wfm-num">{format.whole(day.forecast)}</td>
                      <td colSpan={5} className="wfm-muted">
                        {t('forecasts.report.noData')}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/** A bar for what arrived and a line across it for the forecast: told apart by shape, not only by color */
function DayChart({ report, channel }: { report: ChannelAccuracy; channel: string }) {
  const { t } = useTranslation('wfm');
  const format = useFormat();
  const captionId = useId();
  const { days } = report;
  const width = 960;
  const height = 160;
  const max = Math.max(1, ...days.flatMap((day) => [day.actual, day.forecast]));
  const step = niceStep(max);
  const ceiling = Math.ceil(max / step) * step;
  const slot = width / days.length;
  // one or two days would otherwise be drawn as walls
  const bar = Math.min(slot * 0.6, 48);
  const y = (value: number) => height - (value / ceiling) * height;
  const ticks = Array.from({ length: Math.round(ceiling / step) + 1 }, (_, index) => index * step);
  return (
    <figure className="wfm-chart">
      <ul className="wfm-legend">
        <li data-mark="actual">{t('forecasts.report.actualVolume')}</li>
        <li data-mark="forecast">{t('forecasts.report.forecastVolume')}</li>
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
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={t('forecasts.report.chartLabel', {
            channel,
            actual: format.whole(report.total.actual),
            forecast: format.whole(report.total.forecast),
          })}
          aria-describedby={captionId}
        >
          {ticks.map((tick) => (
            <line
              key={tick}
              className="wfm-chart-grid"
              x1={0}
              x2={width}
              y1={y(tick)}
              y2={y(tick)}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {days.map((day, index) => {
            const middle = slot * (index + 0.5);
            return (
              <g key={day.dateLocal}>
                <title>
                  {day.measured
                    ? t('forecasts.report.chartDay', {
                        day: format.day(day.dateLocal),
                        actual: format.whole(day.actual),
                        forecast: format.whole(day.forecast),
                      })
                    : t('forecasts.report.chartDayMissing', {
                        day: format.day(day.dateLocal),
                        forecast: format.whole(day.forecast),
                      })}
                </title>
                <rect
                  className="wfm-chart-hit"
                  x={slot * index}
                  y={0}
                  width={slot}
                  height={height}
                />
                {day.measured ? (
                  <rect
                    className="wfm-chart-bar"
                    x={middle - bar / 2}
                    y={y(day.actual)}
                    width={bar}
                    height={height - y(day.actual)}
                  />
                ) : null}
                <line
                  className="wfm-chart-forecast"
                  x1={middle - bar * 0.7}
                  x2={middle + bar * 0.7}
                  y1={y(day.forecast)}
                  y2={y(day.forecast)}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
        </svg>
      </div>
      <ol className="wfm-chart-x wfm-chart-days" aria-hidden="true">
        {days.map((day) => (
          <li key={day.dateLocal}>{format.dayNumber(day.dateLocal)}</li>
        ))}
      </ol>
      <figcaption id={captionId} className="wfm-muted">
        {t('forecasts.report.chartCaption')}
      </figcaption>
    </figure>
  );
}
