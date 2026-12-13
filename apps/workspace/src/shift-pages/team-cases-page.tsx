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
  const caseHref = (caseId: string | null) =>
    workspaceRouteUrl(here(), {
      view: 'agent',
      page: 'team-cases',
      ...(caseId ? { item: caseId } : {}),
    });
  return {
    current() {
      const route = parseWorkspaceRoute(here());
      return { ...filter, caseId: route.page === 'team-cases' ? (route.item ?? null) : null };
    },
    href: (route) => caseHref(route.caseId),
    go(route, mode) {
      filter = { status: route.status, assignee: route.assignee };
      const next = caseHref(route.caseId);
      if (mode === 'push') navigateWorkspace(next);
      else window.history.replaceState(null, '', next);
    },
    subscribe(onChange) {
      window.addEventListener('popstate', onChange);
      window.addEventListener('hashchange', onChange);
      return () => {
        window.removeEventListener('popstate', onChange);
        window.removeEventListener('hashchange', onChange);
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
  const navigation = useMemo<CasesNavigation>(
    () => ({
      location: workspaceCasesLocation(),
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
    [historyInShell],
  );
  return (
    <CasesNavigationProvider value={navigation}>
      <CasesPage api={api} identityKey={viewer.identityKey} viewerUserId={viewer.userId} />
    </CasesNavigationProvider>
  );
}
