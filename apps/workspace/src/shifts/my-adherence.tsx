/**
 * #1080 the Agent's own adherence for the last seven days, under their shifts. Read-only; the numbers are computed
 * by the WFM service a few minutes after each shift ends.
 */
import { useEffect, useId, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { MyAdherenceDay, ShiftApi } from './shift-api.js';

const SHOWN_DAYS = 7;

export function MyAdherence({ api, locale }: { api: ShiftApi; locale: string }) {
  const { t } = useTranslation('workspace');
  const headingId = useId();
  const [items, setItems] = useState<MyAdherenceDay[] | null>(null);
  useEffect(() => {
    let active = true;
    api.myAdherence().then(
      (list) => {
        if (active) setItems(list.items.slice(0, SHOWN_DAYS));
      },
      // the section simply stays away when it cannot be read: shifts and time off still work
      () => {
        if (active) setItems([]);
      },
    );
    return () => {
      active = false;
    };
  }, [api]);
  if (!items?.length) return null;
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
      <ul className="aw-v3-items aw-adherence-items" aria-labelledby={headingId}>
        {items.map((item) => (
          <li key={`${item.dateLocal}-${item.siteName}`} className="aw-v3-item aw-adherence-item">
            <div className="aw-work-row">
              <strong>{day(item.dateLocal)}</strong>
              <span
                className="aw-shift-time"
                data-low={(item.adherencePct ?? 100) < 90 || undefined}
              >
                {pct(item.adherencePct)}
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
