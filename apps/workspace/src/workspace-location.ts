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
