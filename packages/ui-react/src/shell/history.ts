import { useSyncExternalStore } from 'react';

/**
 * #1187 U7.2: Back and Forward of the top bar stay inside the loaded document. A step to another document (before a
 * reload, the sign-in page) would drop a call in the Workspace, so it is not offered.
 * Only the browser's Navigation API says which entries belong to this document; without it there are no buttons.
 */
interface HistoryEntry {
  index: number;
  sameDocument: boolean;
}
export interface NavigationApi extends Pick<
  EventTarget,
  'addEventListener' | 'removeEventListener'
> {
  currentEntry: HistoryEntry | null;
  entries(): HistoryEntry[];
}

export type HistorySteps = 'none' | 'back' | 'forward' | 'both';

function navigationApi(): NavigationApi | undefined {
  return (globalThis as { navigation?: NavigationApi }).navigation;
}

export function historySteps(api: NavigationApi): HistorySteps {
  const at = api.currentEntry?.index ?? -1;
  if (at < 0) return 'none';
  const entries = api.entries();
  const back = entries[at - 1]?.sameDocument === true;
  const forward = entries[at + 1]?.sameDocument === true;
  return back && forward ? 'both' : back ? 'back' : forward ? 'forward' : 'none';
}

function subscribe(onChange: () => void): () => void {
  const api = navigationApi();
  api?.addEventListener('currententrychange', onChange);
  return () => api?.removeEventListener('currententrychange', onChange);
}

/** undefined when the browser cannot tell */
export function useHistorySteps(): HistorySteps | undefined {
  return useSyncExternalStore(
    subscribe,
    () => {
      const api = navigationApi();
      return api ? historySteps(api) : undefined;
    },
    () => undefined,
  );
}
