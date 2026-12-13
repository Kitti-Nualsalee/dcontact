/**
 * #1201: the Flow screens load on demand. They pull in the flow engine (a CommonJS workspace package),
 * so the rest of the Console never depends on it, and a Vite server started without this app's config
 * (the browser test servers use `configFile: false`) still serves every other page.
 */
import { lazy, Suspense, type ComponentProps } from 'react';
import type { FlowsPage as FlowsPageComponent } from './flows-page.js';

const FlowsPage = lazy(() =>
  import('./flows-page.js').then((module) => ({ default: module.FlowsPage })),
);

const FlowsHarness = lazy(async () => {
  const [page, harness] = await Promise.all([
    import('./flows-page.js'),
    import('./e2e-flows-api.js'),
  ]);
  harness.installFlowsHarnessNavigation();
  return {
    default: (
      props: Omit<ComponentProps<typeof FlowsPageComponent>, 'api'> & { canEdit: boolean },
    ) => {
      const { canEdit, ...rest } = props;
      return <page.FlowsPage {...rest} api={harness.harnessFlowApi(canEdit)} />;
    },
  };
});

const loading = <main className="flows-page" aria-busy="true" />;

export function LazyFlowsPage(props: ComponentProps<typeof FlowsPageComponent>) {
  return (
    <Suspense fallback={loading}>
      <FlowsPage {...props} />
    </Suspense>
  );
}

/** e2e mode only: the Flow screens on the in-memory API */
export function LazyFlowsHarness(
  props: Omit<ComponentProps<typeof FlowsPageComponent>, 'api'> & { canEdit: boolean },
) {
  return (
    <Suspense fallback={loading}>
      <FlowsHarness {...props} />
    </Suspense>
  );
}
