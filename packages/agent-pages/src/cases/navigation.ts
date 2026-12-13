import { createContext, useContext } from 'react';
import { casesHref, historyHref, parseCasesRoute, type CasesRoute } from './model.js';

/**
 * #1184 U4.3: where the cases page keeps its route and where its links lead depend on the host — the Console keeps
 * the route in the query (`?view=team-cases&case=…`), the Workspace in its hash route (`#/work/team-cases/<id>`).
 * The page itself only asks this object.
 */
export interface CasesLocation {
  /** the route on screen now */
  current(): CasesRoute;
  /** a real href for a route, so a link can still open in a new tab */
  href(route: CasesRoute): string;
  /** show a route: `push` adds a history entry (opening a case), `replace` does not (a filter) */
  go(route: CasesRoute, mode: 'push' | 'replace'): void;
  /** call `onChange` when Back/Forward changes the route */
  subscribe(onChange: () => void): () => void;
}

export interface CasesLink {
  href: string;
  /** handle a plain click in place; true = handled, the browser must not follow the href */
  navigate?: (href: string) => boolean;
}

export interface CasesNavigation {
  location: CasesLocation;
  /** my history of one interaction; undefined = no link */
  historyLink(interactionId: string): CasesLink | undefined;
}

const relative = (url: URL) => url.pathname + url.search;

/** the Console's route: the query of this page, as before U4 */
export const queryCasesLocation: CasesLocation = {
  current: () => parseCasesRoute(new URL(window.location.href)),
  href: (route) => relative(casesHref(new URL(window.location.href), route)),
  go(route, mode) {
    const url = casesHref(new URL(window.location.href), route);
    if (mode === 'push') window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
  },
  subscribe(onChange) {
    window.addEventListener('popstate', onChange);
    return () => window.removeEventListener('popstate', onChange);
  },
};

export function queryCasesNavigation(navigate?: (href: string) => boolean): CasesNavigation {
  return {
    location: queryCasesLocation,
    historyLink: (interactionId) => ({
      href: relative(historyHref(new URL(window.location.href), interactionId)),
      ...(navigate ? { navigate } : {}),
    }),
  };
}

const NavigationContext = createContext<CasesNavigation>(queryCasesNavigation());

export const CasesNavigationProvider = NavigationContext.Provider;
export const useCasesNavigation = () => useContext(NavigationContext);
