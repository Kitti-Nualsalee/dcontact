import {
  LIVE_WINDOW_ACK,
  isLiveWindowResume,
  liveWindowLinkOf,
  originOf,
} from '@d-contact/ui-react';
import { navigateWorkspace, workspaceLinkAction } from './workspace-location.js';

/**
 * #1158: a Console link into this window arrives as a message, never as a navigation (that would drop a call).
 * Only Console's origin is accepted (none when it is not configured), and only an in-place view or panel change is
 * acted on. Console is answered so it can tell the user that Workspace is in another tab.
 */
export function acceptLinksFromConsole(consoleUrl: string | undefined): () => void {
  const consoleOrigin = originOf(consoleUrl);
  if (!consoleOrigin) return () => undefined;
  const onMessage = (event: MessageEvent) => {
    const link = liveWindowLinkOf(event, consoleOrigin, window.location.origin);
    if (!link) return;
    // #1187 U7.1: "Back to workspace" keeps the page and panel this window shows
    const action = isLiveWindowResume(event)
      ? {}
      : workspaceLinkAction(new URL(window.location.href), link);
    if (action?.path) navigateWorkspace(action.path);
    if (action?.hash !== undefined) window.location.hash = action.hash;
    (event.source as Window | null)?.postMessage(
      { type: LIVE_WINDOW_ACK, handled: action !== undefined },
      consoleOrigin,
    );
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}
