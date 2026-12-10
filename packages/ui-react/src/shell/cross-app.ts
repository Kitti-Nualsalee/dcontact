/**
 * #1158 (ADR-041 item 1): a link to the other host app opens in one named window per app instead of a new tab each time.
 *
 * - Console links reuse (and navigate) the one Console window.
 * - Workspace holds live work (call, lease), so a link into an existing Workspace window only brings it forward;
 *   it is never navigated from outside. A Workspace window that does not exist yet is opened at the link.
 *   One document-level click handler (`claimCrossAppWindow`) does this for every link component, menus included.
 * - Without `noopener` the opened page can reach `window.opener`; each app drops a cross-origin opener at boot,
 *   so the two apps cannot script each other.
 */
import type { HostApp } from './navigation.js';

const WINDOW_PREFIX = 'dcontact-';
/** the app whose window is never navigated by a link from the other app */
const LIVE_WINDOW = `${WINDOW_PREFIX}workspace`;

export function crossAppWindowName(hostApp: HostApp): string {
  return `${WINDOW_PREFIX}${hostApp}`;
}

/** props for an anchor that goes to the other host app */
export function crossAppLinkProps(_href: string, hostApp: HostApp): { target: string } {
  return { target: crossAppWindowName(hostApp) };
}

/** an external shell link: the other host app when known, otherwise a plain new tab (links outside D-Contact) */
export function externalLinkProps(link: { href: string; hostApp?: HostApp }): {
  target: string;
  rel?: string;
} {
  return link.hostApp
    ? crossAppLinkProps(link.href, link.hostApp)
    : { target: '_blank', rel: 'noopener noreferrer' };
}

/**
 * bring an existing window forward without navigating it; open it at `href` when there is none.
 * Returns false when the browser blocked the window, so the anchor's own navigation can run.
 */
export function focusOrOpenLiveWindow(href: string, name: string): boolean {
  const opened = window.open('', name);
  if (!opened) return false;
  let blank: boolean;
  try {
    // a window this call just created is about:blank on our origin; an existing Workspace page is cross-origin
    blank = opened.location.href === 'about:blank';
  } catch {
    blank = false;
  }
  if (blank) opened.location.href = href;
  opened.focus();
  return true;
}

/** a plain left click on a link into the live window: bring that window forward instead of navigating it */
export function handleLiveWindowClick(event: MouseEvent): void {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const target = event.target as Element | null;
  const anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
  if (!anchor || anchor.getAttribute('target') !== LIVE_WINDOW) return;
  if (focusOrOpenLiveWindow((anchor as HTMLAnchorElement).href, LIVE_WINDOW))
    event.preventDefault();
}

/**
 * call once at boot, before rendering: gives this top-level window its app name so links from the other app find it,
 * drops an opener from the other app's origin, and makes links into the live window bring it forward.
 * Our own same-origin openers (sign-in popup, D-Phone popup, embed owner window) keep theirs.
 */
export function claimCrossAppWindow(hostApp: HostApp, win: Window = window): void {
  if (win.top !== win) return;
  dropCrossAppOpener(win);
  // a named window (D-Phone popup, embed owner) keeps its own name
  if (!win.name) win.name = crossAppWindowName(hostApp);
  win.document?.addEventListener('click', handleLiveWindowClick);
}

export function dropCrossAppOpener(win: Window = window): void {
  const opener = win.opener as Window | null;
  if (!opener) return;
  try {
    if (opener.location.origin === win.location.origin) return;
  } catch {
    /* cross-origin: fall through */
  }
  win.opener = null;
}
