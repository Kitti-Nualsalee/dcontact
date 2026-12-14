/** AM3 pieces shared by the three tabs of the Dispositions page */
import { useCallback, useEffect, useState } from 'react';
import { Button, Dialog } from '@d-contact/ui-react';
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
  // a text field marks its input; a select marks its wrapper, whose trigger takes the focus
  const field = root?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid] button');
  field?.focus();
  return !!field;
}

/** focuses what `find` returns once the next paint has put it on the page */
export function focusLater(find: () => HTMLElement | null | undefined) {
  window.requestAnimationFrame(() => find()?.focus());
}

/** focuses the first match among `selectors` once the next paint has put it on the page */
export function focusFirst(...selectors: string[]) {
  focusLater(() => {
    for (const selector of selectors) {
      if (!selector) continue;
      const found = document.querySelector<HTMLElement>(selector);
      if (
        found &&
        found.getAttribute('aria-disabled') !== 'true' &&
        !found.hasAttribute('disabled')
      )
        return found;
    }
    return null;
  });
}

/** focuses `selector` as soon as it is on the page (a row that is not listed until the next read), else `fallback` */
export function focusWhenPresent(selector: string, fallback: string, frames = 120) {
  let left = frames;
  const tick = () => {
    const found = document.querySelector<HTMLElement>(selector);
    if (found) return found.focus();
    if ((left -= 1) > 0) return void window.requestAnimationFrame(tick);
    document.querySelector<HTMLElement>(fallback)?.focus();
  };
  window.requestAnimationFrame(tick);
}

/** asks, in a dialog, whether to throw away changes that are not saved */
export function DiscardDialog({ onKeep, onDiscard }: { onKeep(): void; onDiscard(): void }) {
  const { t } = useText();
  return (
    <Dialog
      isOpen
      role="alertdialog"
      onOpenChange={(open) => (open ? undefined : onKeep())}
      title={t('discard')}
      footer={() => (
        <>
          <Button variant="ghost" onPress={onKeep}>
            {t('keepEditing')}
          </Button>
          <Button variant="danger" onPress={onDiscard}>
            {t('discardAction')}
          </Button>
        </>
      )}
    >
      <p className="dp-form">{t('discardBody')}</p>
    </Dialog>
  );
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
