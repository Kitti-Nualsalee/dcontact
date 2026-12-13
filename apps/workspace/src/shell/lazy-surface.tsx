import {
  Component,
  Suspense,
  lazy,
  useMemo,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, crossAppLinkProps } from '@d-contact/ui-react';
import './lazy-surface.css';

/**
 * #1184 U4.1: a page of the menu loads its code when it is first opened. A deploy removes the old build's files,
 * so a page that was never opened may fail to load until the Workspace is reloaded: the failure says so and
 * offers to reload when no work is in hand, and to open the page in the management tab. There is no retry in
 * place: the browser keeps a failed module import for the rest of the page load.
 */

/** the page's code could not be fetched — unlike an error the page itself throws while it runs */
class PageLoadError extends Error {
  constructor(readonly reason: unknown) {
    super('Workspace page code failed to load');
  }
}

interface BoundaryProps {
  fallback: (error: unknown) => ReactNode;
  children: ReactNode;
}

class LoadBoundary extends Component<BoundaryProps, { error: unknown }> {
  state: { error: unknown } = { error: undefined };

  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error('Page failed to load') };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.warn('Workspace page failed', error, info.componentStack);
  }

  render() {
    return this.state.error !== undefined
      ? this.props.fallback(this.state.error)
      : this.props.children;
  }
}

export interface LazySurfaceProps<P extends object> {
  /** the page's module, imported on first render */
  load: () => Promise<{ default: ComponentType<P> }>;
  props: P;
  /** a work item is in hand: the page offers no reload */
  workInHand: boolean;
  /** the same page in the management tab, when it has one */
  managementHref?: string;
}

export function LazySurface<P extends object>({
  load,
  props,
  workInHand,
  managementHref,
}: LazySurfaceProps<P>) {
  const { t } = useTranslation('workspace');
  const Page = useMemo(
    () =>
      lazy(() =>
        load().catch((reason: unknown) => {
          throw new PageLoadError(reason);
        }),
      ),
    [load],
  );
  // a skeleton of a page: a title and a few rows, so the content area does not jump when the page arrives
  const loading = (
    <div
      className="aw-lazy-surface aw-lazy-surface-skeleton"
      role="status"
      aria-busy="true"
      aria-label={t('shellV3.page.loading')}
    >
      <span className="aw-lazy-surface-skeleton-title" aria-hidden="true" />
      {[0, 1, 2].map((row) => (
        <span key={row} className="aw-lazy-surface-skeleton-row" aria-hidden="true" />
      ))}
    </div>
  );
  return (
    <LoadBoundary
      fallback={(error) => (
        <div className="aw-lazy-surface aw-lazy-surface-failed" role="alert">
          <h1>{t('shellV3.page.failed')}</h1>
          <p>
            {error instanceof PageLoadError
              ? workInHand
                ? t('shellV3.page.failedBusy')
                : t('shellV3.page.failedIdle')
              : workInHand
                ? t('shellV3.page.brokenBusy')
                : t('shellV3.page.brokenIdle')}
          </p>
          <div className="aw-lazy-surface-actions">
            {workInHand ? null : (
              <Button variant="secondary" onPress={() => window.location.reload()}>
                {t('shellV3.page.reload')}
              </Button>
            )}
            {managementHref ? (
              <a
                className="aw-lazy-surface-link"
                href={managementHref}
                {...crossAppLinkProps(managementHref, 'console')}
              >
                {t('shellV3.page.openInManagement')}
              </a>
            ) : null}
          </div>
        </div>
      )}
    >
      <Suspense fallback={loading}>
        <Page {...props} />
      </Suspense>
    </LoadBoundary>
  );
}
