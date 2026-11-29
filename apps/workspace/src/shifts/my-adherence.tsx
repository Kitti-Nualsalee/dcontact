/**
 * #1080 the Agent's own adherence for the last seven days, under their shifts. Read-only; the numbers are computed
 * by the WFM service a few minutes after each shift ends.
 */
import { useEffect, useId, useState } from 'react';
import { Button } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import type { MyAdherenceDay, ShiftApi } from './shift-api.js';

const SHOWN_DAYS = 7;

export function MyAdherence({ api, locale }: { api: ShiftApi; locale: string }) {
  const { t } = useTranslation('workspace');
  const headingId = useId();
  const [items, setItems] = useState<MyAdherenceDay[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    api.myAdherence().then(
      (list) => {
        if (active) setItems(list.items.slice(0, SHOWN_DAYS));
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [api, round]);
  // nothing computed yet (no finished published shift): the section stays away
  if (items && !items.length && !failed) return null;
  const day = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  const pct = (value: number | null) => (value === null ? '—' : t('adherence.pct', { value }));
  return (
    <section className="aw-time-off" aria-labelledby={headingId}>
      <h3 id={headingId} className="aw-shift-week-title">
        {t('adherence.title')}
      </h3>
      {failed ? (
        <div className="aw-shift-stale" role="status">
          <span>{t('adherence.loadFailed')}</span>
          <Button size="sm" variant="secondary" onPress={() => setRound((value) => value + 1)}>
            {t('shifts.retry')}
          </Button>
        </div>
      ) : null}
      {!items && !failed ? (
        <div
          className="aw-shift-skeleton"
          role="status"
          aria-busy="true"
          aria-label={t('adherence.loading')}
        >
          {[0, 1].map((row) => (
            <span key={row} className="aw-shift-skeleton-row" aria-hidden="true" />
          ))}
        </div>
      ) : null}
      <ul className="aw-v3-items aw-adherence-items" aria-labelledby={headingId}>
        {(items ?? []).map((item) => (
          <li key={`${item.dateLocal}-${item.siteName}`} className="aw-v3-item aw-adherence-item">
            <div className="aw-work-row">
              <strong>{day(item.dateLocal)}</strong>
              <span
                className="aw-shift-time"
                data-low={(item.adherencePct ?? 100) < 90 || undefined}
              >
                {pct(item.adherencePct)}
                {(item.adherencePct ?? 100) < 90 ? ` · ${t('adherence.low')}` : ''}
              </span>
            </div>
            <span className="aw-work-meta">
              {t('adherence.meta', {
                conformance: pct(item.conformancePct),
                count: item.exceptions.length,
              })}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
