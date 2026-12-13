/** #1073 pieces shared by the WFM Console pages: loading a list, the error banner and the skeleton */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';
import { WfmApiError } from './api.js';
import { wfmErrorKey, type WfmErrorKey } from './model.js';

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

export type Loaded<T> = ReturnType<typeof useLoad<{ items: T[] }>>[0];

export function ListFrame<T>({
  state,
  label,
  empty,
  onRetry,
  onSignIn,
  children,
}: {
  state: Loaded<T>;
  label: string;
  empty: string;
  onRetry(): void;
  onSignIn?: () => void;
  children: (items: T[]) => ReactNode;
}) {
  const { t } = useTranslation('wfm');
  const items = state.data?.items ?? [];
  return (
    <>
      {state.status === 'failed' ? (
        <LoadAlert error={state.error} onRetry={onRetry} onSignIn={onSignIn} />
      ) : null}
      {state.status === 'loading' && !state.data ? <ListSkeleton label={t('loading')} /> : null}
      {state.status === 'ready' && items.length === 0 ? <p className="wfm-empty">{empty}</p> : null}
      {items.length > 0 ? (
        <div
          className="wfm-scroll"
          aria-label={label}
          data-stale={state.status === 'loading' || undefined}
        >
          {children(items)}
        </div>
      ) : null}
    </>
  );
}

/** the message under a field the API pointed at, or a banner for the rest */
export function useFormError() {
  const { t } = useTranslation('wfm');
  const [error, setError] = useState<{ key: WfmErrorKey; field?: string }>();
  return {
    error,
    clear: () => setError(undefined),
    fail: (failure: unknown) => setError(wfmErrorKey(failure)),
    on: (field: string) =>
      error?.field === field || error?.field?.startsWith(`${field}.`)
        ? t(`errors.${error.key}`)
        : undefined,
    banner: (fields: readonly string[]) =>
      error &&
      !fields.some((field) => error.field === field || error.field?.startsWith(`${field}.`))
        ? t(`errors.${error.key}`)
        : undefined,
  };
}
