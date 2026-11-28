/** #1073 pieces shared by the WFM Console pages: loading a list, the error banner and the skeleton */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import { WfmApiError } from './api.js';
import { wfmErrorKey } from './model.js';

export type LoadState<T> =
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

/** why a list could not be read, with the way out: sign in again or try again */
export function LoadAlert({
  error,
  onRetry,
  onSignIn,
}: {
  error: unknown;
  onRetry(): void;
  onSignIn?: () => void;
}) {
  const { t } = useTranslation('wfm');
  const { key } = wfmErrorKey(error);
  const status = error instanceof WfmApiError ? error.status : 500;
  return (
    <section role="alert" className="wfm-alert">
      <p>{t(`errors.${key}`)}</p>
      {status === 401 && onSignIn ? <Button onPress={onSignIn}>{t('signIn')}</Button> : null}
      {status !== 403 ? <Button onPress={onRetry}>{t('retry')}</Button> : null}
    </section>
  );
}

export function ListSkeleton({ label, rows = 4 }: { label: string; rows?: number }) {
  return (
    <div className="wfm-skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className="wfm-skeleton-row" />
      ))}
    </div>
  );
}

/** a number field's text as a number, `undefined` when empty, `NaN` when not a number */
export function numberOf(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}
