import { useSyncExternalStore } from 'react';

/**
 * #1158 (ADR-041): switching between the agent and supervisor views is a client navigation, not a document load,
 * so the softphone, the work-session lease and the token in memory stay where they are.
 */
export type WorkspaceView = 'agent' | 'supervisor';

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

const PANELS = new Set(['#chat', '#phone']);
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
  if (PANELS.has(link.hash)) {
    if (link.hash !== current.hash || action.path) action.hash = link.hash;
  } else if (sameView && PANELS.has(current.hash)) action.hash = '';
  return action;
}
