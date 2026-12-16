/** #1214 pieces shared by the Business hours list and its two editors */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { Schedule } from './api.js';
import { changeMoment, type WeeklyGroup } from './model.js';

type LoadState<T> =
  | { status: 'loading'; data?: T }
  | { status: 'ready'; data: T }
  | { status: 'failed'; data?: T; error: unknown };

/** loads once per `key`, keeps the last data while reloading so the page does not jump */
export function useLoad<T>(load: () => Promise<T>, key: string) {
  const [state, setState] = useState<LoadState<T>>({ status: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let active = true;
    setState((current) => ({ status: 'loading', data: current.data }));
    load().then(
      (data) => {
        if (active) setState({ status: 'ready', data });
      },
      (error: unknown) => {
        if (active) setState((current) => ({ status: 'failed', data: current.data, error }));
      },
    );
    return () => {
      active = false;
    };
    // `load` is recreated on every render; `key` and `round` say when to load again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, round]);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  return [state, reload] as const;
}

/** keys built at run time (a day number, an error code) cannot be checked against the catalog type */
export type LooseText = (key: string, options?: Record<string, unknown>) => string;

export function useText() {
  const { t, i18n } = useTranslation('businessHours');
  return {
    t,
    tx: t as unknown as LooseText,
    locale: i18n.language === 'en' ? 'en-GB' : 'th-TH',
  };
}

/** the name and what it is; a schedule that observes a closure set has no kind */
export const userName = (user: Schedule['usedBy'][number], tx: LooseText) =>
  user.kind
    ? tx(user.kind === 'QUEUE' ? 'schedules.queueUser' : 'schedules.flowUser', { name: user.name })
    : user.name;

/** `Mon–Fri 09:00–18:00`, one line per run of days with the same windows */
export function weeklyLines(groups: readonly WeeklyGroup[], tx: LooseText): string[] {
  return groups.map((group) => {
    const days =
      group.from === group.to
        ? tx(`daysShort.${group.from}`)
        : `${tx(`daysShort.${group.from}`)}–${tx(`daysShort.${group.to}`)}`;
    return `${days} ${group.windows.map((window) => `${window.open}–${window.close}`).join(', ')}`;
  });
}

/** what a saved schedule answers now, and when that changes */
export function nowText(schedule: Schedule, now: Date, tx: LooseText, locale: string) {
  return {
    state: tx(schedule.open ? 'schedules.open' : 'schedules.closed'),
    detail: schedule.changesAt
      ? tx(schedule.open ? 'schedules.untilClose' : 'schedules.untilOpen', {
          when: changeMoment(schedule.changesAt, now, schedule.timezone, locale),
        })
      : tx('schedules.noChange'),
  };
}

/** a local date (`YYYY-MM-DD`) as people read it; the year is left out for a date that recurs */
export function dateText(date: string, locale: string, withYear: boolean): string {
  const at = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return date;
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' } : {}),
  }).format(at);
}

/** moves to the first field marked as wrong inside `root`; `false` when there is none */
export function focusFirstInvalid(root: HTMLElement | null): boolean {
  const field = root?.querySelector<HTMLElement>('[aria-invalid="true"]');
  field?.focus();
  return !!field;
}

/** focuses what `find` returns once the next paint has put it on the page */
export function focusLater(find: () => HTMLElement | null | undefined) {
  window.requestAnimationFrame(() => find()?.focus());
}

/** asks before the browser leaves the page while a draft has changes that are not saved */
export function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const before = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', before);
    return () => window.removeEventListener('beforeunload', before);
  }, [dirty]);
}
