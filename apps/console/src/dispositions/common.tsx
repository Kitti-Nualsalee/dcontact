/** AM3 pieces shared by the three tabs of the Dispositions page */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { QueueRef } from './api.js';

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

/** keys built at run time (an error code, an outcome kind) cannot be checked against the catalog type */
export type LooseText = (key: string, options?: Record<string, unknown>) => string;

export function useText() {
  const { t, i18n } = useTranslation('dispositions');
  return {
    t,
    tx: t as unknown as LooseText,
    language: (i18n.language === 'en' ? 'en' : 'th') as 'th' | 'en',
  };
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

/** the queues that block a change, one per line */
export function QueueList({ queues }: { queues: readonly QueueRef[] }) {
  return (
    <ul className="dp-lines">
      {queues.map((queue) => (
        <li key={queue.id}>{queue.name}</li>
      ))}
    </ul>
  );
}
