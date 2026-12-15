/** #1222 number and date formats and the chart scale shared by the forecast pages */
import { useMemo } from 'react';
import { useLocale } from '@d-contact/i18n/react';

export function useFormat() {
  const { locale } = useLocale();
  return useMemo(() => {
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const whole = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    const day = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
    const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
    const dated = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    const stamp = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
    const dayNumber = new Intl.DateTimeFormat(locale, { day: 'numeric', timeZone: 'UTC' });
    const signed = new Intl.NumberFormat(locale, {
      maximumFractionDigits: 0,
      signDisplay: 'exceptZero',
    });
    return {
      dayNumber: (dateLocal: string) => dayNumber.format(new Date(`${dateLocal}T00:00:00Z`)),
      signed: (value: number) => signed.format(value),
      number: (value: number) => number.format(value),
      whole: (value: number) => whole.format(value),
      day: (dateLocal: string) => day.format(new Date(`${dateLocal}T00:00:00Z`)),
      date: (dateLocal: string) => date.format(new Date(`${dateLocal}T00:00:00Z`)),
      dated: (dateLocal: string) => dated.format(new Date(`${dateLocal}T00:00:00Z`)),
      stamp: (iso: string) => stamp.format(new Date(iso)),
    };
  }, [locale]);
}

/** a round step that cuts an axis up to `max` in about four */
export function niceStep(max: number): number {
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
}
