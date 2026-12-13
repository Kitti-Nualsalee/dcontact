import { useSyncExternalStore } from 'react';

/**
 * #1158 (ADR-041): switching between the agent and supervisor views is a client navigation, not a document load,
 * so the softphone, the work-session lease and the token in memory stay where they are.
 */
export type WorkspaceView = 'agent' | 'supervisor';
export type WorkspacePanel = 'chat' | 'phone';

/**
 * #1158 U2: one place that reads where the Workspace is — the query keeps the base view (agent or supervisor)
 * and the hash says what is on top of it. Both URL shapes are read everywhere:
 * - the v3 shell writes routes: `#/work[/<page>]`, `?view=supervisor#/team/<page>`, `#/chat`, `#/phone`
 * - links from before keep working: `#chat`, `#phone`, `?view=supervisor`
 */
export interface WorkspaceRoute {
  view: WorkspaceView;
  panel?: WorkspacePanel;
  /** a page inside the view (`#/work/callbacks`, `#/team/live`) */
  page?: string;
  /** #1184 U4: one thing on that page (`#/work/team-cases/<case id>`); an opaque id the page checks itself */
  item?: string;
}

const PAGE = /^[a-z][a-z0-9-]{0,31}$/;
const ITEM = /^[A-Za-z0-9-]{1,64}$/;

function queryView(url: URL): WorkspaceView {
  return url.searchParams.get('view') === 'supervisor' ? 'supervisor' : 'agent';
}

export function parseWorkspaceRoute(url: URL): WorkspaceRoute {
  const view = queryView(url);
  if (!url.hash.startsWith('#/')) {
    if (url.hash === '#chat') return { view, panel: 'chat' };
    if (url.hash === '#phone') return { view, panel: 'phone' };
    return { view };
  }
  const [area, page, item] = url.hash.slice(2).split('/');
  const withPage = (route: WorkspaceRoute): WorkspaceRoute =>
    page && PAGE.test(page)
      ? { ...route, page, ...(item && ITEM.test(item) ? { item } : {}) }
      : route;
  if (area === 'chat' || area === 'phone') return { view, panel: area };
  if (area === 'team') return withPage({ view: 'supervisor' });
  if (area === 'work') return withPage({ view: 'agent' });
  return { view };
}

/** the v3 URL of a route; the tenant and every other query parameter stay */
export function workspaceRouteUrl(current: URL, route: WorkspaceRoute): string {
  const url = new URL(current.href);
  if (route.view === 'supervisor') url.searchParams.set('view', 'supervisor');
  else url.searchParams.delete('view');
  const item = route.item ? `/${encodeURIComponent(route.item)}` : '';
  if (route.panel) url.hash = `#/${route.panel}`;
  else if (route.view === 'supervisor')
    url.hash = `#/team/${route.page ?? 'live'}${route.page ? item : ''}`;
  else url.hash = route.page ? `#/work/${route.page}${item}` : '#/work';
  return `${url.pathname}${url.search}${url.hash}`;
}

export function navigateWorkspaceRoute(route: WorkspaceRoute): void {
  const current = new URL(window.location.href);
  const next = workspaceRouteUrl(current, route);
  if (next === `${current.pathname}${current.search}${current.hash}`) return;
  navigateWorkspace(next);
}

const NAVIGATED = 'popstate';

/** same page, same tenant, only `view` differs: the switch can happen in place */
export function isWorkspaceViewSwitch(current: URL, destination: URL): boolean {
  if (destination.origin !== current.origin || destination.pathname !== current.pathname)
    return false;
  const rest = (url: URL) => {
    const params = new URLSearchParams(url.search);
    params.delete('view');
    params.sort();
    return params.toString();
  };
  return (
    rest(current) === rest(destination) &&
    (current.searchParams.get('view') ?? '') !== (destination.searchParams.get('view') ?? '')
  );
}

/** the URL of a view: `?view=supervisor` or no `view`; the hash (chat, phone) is left behind */
export function workspaceViewUrl(current: URL, view: WorkspaceView): string {
  const url = new URL(current.href);
  if (view === 'agent') url.searchParams.delete('view');
  else url.searchParams.set('view', view);
  url.hash = '';
  return `${url.pathname}${url.search}`;
}

export function navigateWorkspace(path: string): void {
  window.history.pushState(null, '', path);
  // listeners (this hook, the shell's hash state) already follow popstate
  window.dispatchEvent(new PopStateEvent(NAVIGATED));
}

export function navigateWorkspaceView(view: WorkspaceView): void {
  navigateWorkspace(workspaceViewUrl(new URL(window.location.href), view));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener('hashchange', onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener('hashchange', onChange);
  };
}

/** the current URL; re-renders on back/forward and on an in-place navigation */
export function useWorkspaceLocation(): string {
  return useSyncExternalStore(
    subscribe,
    () => window.location.href,
    () => window.location.href,
  );
}

const LINKABLE_VIEWS = new Set(['', 'supervisor']);

export interface WorkspaceLinkAction {
  /** the view's URL to push, when the link changes view */
  path?: string;
  /** the panel hash to set (`#chat`, `#phone`) or '' to close the panel */
  hash?: string;
}

/**
 * #1158: what a link from the other app does in this window, without loading a document.
 * Undefined when the link is not for this page and tenant, or names a view this window does not have;
 * an empty action when the window already shows what the link points at.
 */
export function workspaceLinkAction(current: URL, link: URL): WorkspaceLinkAction | undefined {
  if (link.origin !== current.origin || link.pathname !== current.pathname) return undefined;
  const view = link.searchParams.get('view') ?? '';
  if (!LINKABLE_VIEWS.has(view)) return undefined;
  const sameView = (current.searchParams.get('view') ?? '') === view;
  if (!sameView && !isWorkspaceViewSwitch(current, link)) return undefined;
  if (sameView) {
    const rest = (url: URL) => {
      const params = new URLSearchParams(url.search);
      params.delete('view');
      params.sort();
      return params.toString();
    };
    if (rest(current) !== rest(link)) return undefined;
  }
  const action: WorkspaceLinkAction = {};
  if (!sameView) action.path = `${link.pathname}${link.search}`;
  const linkPanel = parseWorkspaceRoute(link).panel;
  const currentPanel = parseWorkspaceRoute(current).panel;
  if (linkPanel) {
    if (linkPanel !== currentPanel || action.path) action.hash = link.hash;
  } else if (sameView && currentPanel) action.hash = '';
  return action;
}
