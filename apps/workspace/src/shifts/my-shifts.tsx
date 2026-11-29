/**
 * #1073 the "My shifts" tab of the work list: the Agent's published shifts for the next four weeks, by week,
 * in the Agent's own time zone. Read-only (no swap); time off is asked for in `time-off-panel.tsx`. The parent (WorkspaceApp)
 * owns the data; this file only shows it.
 */
import { Button, StatusChip } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import type { MyShift } from './shift-api.js';
import { activityKey, lengthOf, relativeDay, shiftWeeks, type ShiftRow } from './shift-model.js';
import './shifts.css';

interface Props {
  items: readonly MyShift[];
  status: 'loading' | 'ready' | 'failed';
  now: number;
  locale: string;
  onRetry(): void;
  /** the viewer's IANA zone; the browser's by default (tests pin it) */
  timeZone?: string;
}

const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function MyShifts({ items, status, now, locale, onRetry, timeZone = viewerZone() }: Props) {
  const { t } = useTranslation('workspace');
  const time = (iso: string, zone = timeZone) =>
    new Date(iso).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: zone,
    });
  const day = (date: string, options: Intl.DateTimeFormatOptions) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, { ...options, timeZone: 'UTC' });
  const activity = (code: string) => {
    const key = activityKey(code);
    return key ? t(key) : code;
  };

  if (status === 'failed' && items.length === 0) {
    return (
      <div className="aw-empty">
        <strong>{t('shifts.loadFailed')}</strong>
        <Button size="sm" variant="secondary" onPress={onRetry}>
          {t('shifts.retry')}
        </Button>
      </div>
    );
  }
  if (items.length === 0) {
    return status === 'loading' ? (
      <div
        className="aw-shift-skeleton"
        role="status"
        aria-busy="true"
        aria-label={t('shifts.loading')}
      >
        {[0, 1, 2].map((row) => (
          <span key={row} className="aw-shift-skeleton-row" aria-hidden="true" />
        ))}
      </div>
    ) : (
      <div className="aw-empty">
        <strong>{t('shifts.empty')}</strong>
        <span>{t('shifts.emptyHint')}</span>
      </div>
    );
  }

  const weeks = shiftWeeks(items, now, timeZone);
  const row = ({ shift, date, phase, siteClockDiffers }: ShiftRow) => {
    const relative = relativeDay(date, now, timeZone);
    const length = lengthOf(shift.startUtc, shift.endUtc);
    const dayLabel = day(date, { weekday: 'short', day: 'numeric', month: 'short' });
    return (
      <li key={shift.id} className="aw-v3-item aw-shift-item" data-phase={phase}>
        <div className="aw-work-row">
          <strong>{relative ? `${t(`shifts.${relative}`)} · ${dayLabel}` : dayLabel}</strong>
          {phase === 'now' ? (
            <StatusChip status="success">{t('shifts.now')}</StatusChip>
          ) : phase === 'next' ? (
            <StatusChip status="accent">{t('shifts.next')}</StatusChip>
          ) : phase === 'ended' ? (
            <StatusChip status="neutral">{t('shifts.ended')}</StatusChip>
          ) : null}
          {shift.onTimeOff ? (
            <StatusChip status="attention">{t('shifts.onTimeOff')}</StatusChip>
          ) : null}
        </div>
        <span className="aw-shift-time">
          {t('shifts.range', { start: time(shift.startUtc), end: time(shift.endUtc) })}
          <span className="aw-work-meta">
            {' '}
            ·{' '}
            {length.minutes
              ? t('shifts.lengthHoursMinutes', { hours: length.hours, minutes: length.minutes })
              : t('shifts.lengthHours', { count: length.hours })}
          </span>
        </span>
        <span className="aw-work-meta">
          {t('shifts.meta', { code: shift.templateCode, site: shift.siteName })}
        </span>
        {shift.segments.length ? (
          <ul className="aw-shift-segments" aria-label={t('shifts.segmentsLabel')}>
            {shift.segments.map((segment) => (
              <li key={`${segment.activity}-${segment.startUtc}`}>
                {t('shifts.segment', {
                  activity: activity(segment.activity),
                  start: time(segment.startUtc),
                  end: time(segment.endUtc),
                })}
              </li>
            ))}
          </ul>
        ) : null}
        {siteClockDiffers ? (
          <span className="aw-work-meta aw-shift-site-clock">
            {t('shifts.siteClock', {
              site: shift.siteName,
              start: time(shift.startUtc, shift.timezone),
              end: time(shift.endUtc, shift.timezone),
              zone: shift.timezone,
            })}
          </span>
        ) : null}
      </li>
    );
  };

  return (
    <>
      {status === 'failed' ? (
        <div className="aw-shift-stale" role="status">
          <span>{t('shifts.stale')}</span>
          <Button size="sm" variant="secondary" onPress={onRetry}>
            {t('shifts.retry')}
          </Button>
        </div>
      ) : null}
      <p className="aw-copy aw-shift-zone">{t('shifts.zoneNote', { zone: timeZone })}</p>
      {weeks.map((week) => {
        const headingId = `aw-shift-week-${week.monday}`;
        return (
          <section key={week.monday} className="aw-shift-week" aria-labelledby={headingId}>
            <h3 id={headingId} className="aw-shift-week-title">
              {t('shifts.week', {
                from: day(week.monday, { day: 'numeric', month: 'short' }),
                to: day(week.sunday, { day: 'numeric', month: 'short' }),
              })}
            </h3>
            <ul className="aw-v3-items aw-shift-items">{week.rows.map(row)}</ul>
          </section>
        );
      })}
    </>
  );
}
