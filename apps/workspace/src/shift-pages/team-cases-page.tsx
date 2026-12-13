import { useMemo, useRef } from 'react';
import {
  CasesNavigationProvider,
  CasesPage,
  createCasesApi,
  type CasesLocation,
  type CasesNavigation,
} from '@d-contact/agent-pages';
import { DEFAULT_FILTER, type CaseFilterState } from '@d-contact/agent-pages/model';
import {
  navigateWorkspace,
  parseWorkspaceRoute,
  workspaceRouteUrl,
} from '../workspace-location.js';
import type { ShiftPageProps } from './shift-pages.js';

const here = () => new URL(window.location.href);

/**
 * #1184 U4.3: the team's cases in the Workspace. The open case is the route's item (`#/work/team-cases/<id>`), so
 * Back returns to the list and a case can be linked; the filter stays in memory for this page load.
 */
export function workspaceCasesLocation(): CasesLocation {
  let filter: CaseFilterState = DEFAULT_FILTER;
  // the page stays mounted while another page of the shell is open: it keeps the case it showed last
  // (and an unsent note) until the route is the cases page again
  const caseOf = () => {
    const route = parseWorkspaceRoute(here());
    return route.view === 'agent' && route.page === 'team-cases' && !route.panel
      ? { here: true, caseId: route.item ?? null }
      : { here: false, caseId: null };
  };
  let lastCase: string | null = caseOf().caseId;
  const caseHref = (caseId: string | null) =>
    workspaceRouteUrl(here(), {
      view: 'agent',
      page: 'team-cases',
      ...(caseId ? { item: caseId } : {}),
    });
  return {
    current() {
      const now = caseOf();
      if (now.here) lastCase = now.caseId;
      return { ...filter, caseId: lastCase };
    },
    href: (route) => caseHref(route.caseId),
    go(route, mode) {
      filter = { status: route.status, assignee: route.assignee };
      lastCase = route.caseId;
      const next = caseHref(route.caseId);
      if (mode === 'push') navigateWorkspace(next);
      else window.history.replaceState(null, '', next);
    },
    subscribe(onChange) {
      const onRoute = () => {
        if (caseOf().here) onChange();
      };
      window.addEventListener('popstate', onRoute);
      window.addEventListener('hashchange', onRoute);
      return () => {
        window.removeEventListener('popstate', onRoute);
        window.removeEventListener('hashchange', onRoute);
      };
    },
  };
}

export default function TeamCasesPage({
  apiBaseUrl,
  accessToken,
  viewer,
  hasPage,
}: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createCasesApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  const historyInShell = hasPage('agent-history');
  const location = useMemo(() => workspaceCasesLocation(), []);
  const navigation = useMemo<CasesNavigation>(
    () => ({
      location,
      historyLink: (interactionId) => {
        if (!historyInShell) return undefined;
        const href = workspaceRouteUrl(here(), {
          view: 'agent',
          page: 'agent-history',
          item: interactionId,
        });
        return {
          href,
          navigate: (target) => {
            navigateWorkspace(target);
            return true;
          },
        };
      },
    }),
    [historyInShell, location],
  );
  return (
    <CasesNavigationProvider value={navigation}>
      <CasesPage api={api} identityKey={viewer.identityKey} viewerUserId={viewer.userId} />
    </CasesNavigationProvider>
  );
}
