import { liveWindowLinkOf } from '@d-contact/ui-react';
import { isWorkspaceViewSwitch, navigateWorkspace } from './workspace-location.js';

/**
 * #1158: a Console link into this window arrives as a message, never as a navigation (that would drop a call).
 * Only Console's origin is accepted, and only a view switch is acted on; any other link just leaves this page as is.
 */
export function acceptLinksFromConsole(consoleOrigin: string | undefined): () => void {
  const onMessage = (event: MessageEvent) => {
    const link = liveWindowLinkOf(event, consoleOrigin, window.location.origin);
    if (link && isWorkspaceViewSwitch(new URL(window.location.href), link))
      navigateWorkspace(`${link.pathname}${link.search}`);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}
