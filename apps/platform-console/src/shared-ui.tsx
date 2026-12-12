/** small pieces every page of the Platform Console uses */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { Badge, Button } from '@d-contact/ui-react';
import { PlatformApiError } from './api.js';
import type { ErrorEnvelope, Tone } from './model.js';
import { usePlatformText } from './use-platform-text.js';

/** counts in-app page changes — the first page does not move focus (so the first Tab hits the skip link) */
export const NavigationContext = createContext(0);

export function asEnvelope(error: unknown): ErrorEnvelope {
  if (error instanceof PlatformApiError) return error.envelope;
  return { status: 0, code: 'NETWORK', title: 'network', correlationId: null, retryable: true };
}

/** page heading — receives focus every time a page opens, so screen readers know the page changed */
export function PageHeading({
  title,
  subtitle,
  actions,
  children,
  focusKey,
}: {
  title: string;
  subtitle?: string;
  focusKey?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const navigations = useContext(NavigationContext);
  const previousFocusKey = useRef(focusKey);
  useEffect(() => {
    if (navigations > 0 || previousFocusKey.current !== focusKey) heading.current?.focus();
    previousFocusKey.current = focusKey;
  }, [focusKey, navigations]);
  return (
    <section className="page">
      <div className="page-head">
        <div>
          <h1 ref={heading} tabIndex={-1}>
            {title}
          </h1>
          {subtitle ? <p className="muted">{subtitle}</p> : null}
        </div>
        {actions ? <div className="actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Chip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <Badge tone={tone === 'danger' ? 'critical' : tone === 'warning' ? 'attention' : tone}>
      {children}
    </Badge>
  );
}

export function ErrorAlert({ error, onRetry }: { error: ErrorEnvelope; onRetry?: () => void }) {
  const { t, errorMessage } = usePlatformText();

  return (
    <div role="alert" className="callout danger">
      <strong>{errorMessage(error)}</strong>
      {error.correlationId ? (
        <span className="muted small">
          {' '}
          · {t('common.reference')} {error.correlationId}
        </span>
      ) : null}
      {onRetry && error.retryable ? (
        <div className="actions">
          <Button onPress={onRetry}>{t('common.retry')}</Button>
        </div>
      ) : null}
    </div>
  );
}
