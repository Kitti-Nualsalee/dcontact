/**
 * #1158 (ADR-041 item 1): a link to the other host app opens in one named window per app and tenant,
 * instead of a new tab each time.
 *
 * - Console links reuse (and navigate) the one Console window.
 * - Workspace holds live work (call, lease), so a link into an existing Workspace window only brings it forward;
 *   it is never navigated from outside. A Workspace window that does not exist yet is opened at the link.
 *   One document-level click handler (`claimCrossAppWindow`) does this for every link component, menus included.
 * - The opener is kept: browsers find a named window of another origin only while the windows stay related,
 *   and dropping `window.opener` cuts that relation. Both windows are D-Contact apps; a page that must not trust its
 *   opener checks the opener's origin (Workspace's sign-in popup callback does).
 */
import type { HostApp } from './navigation.js';

const WINDOW_PREFIX = 'dcontact-';
const SEPARATOR = '|';
/** the app whose window is never navigated by a link from the other app */
const LIVE_APP: HostApp = 'workspace';

/** one window per app, host and tenant: a link of tenant A never lands in tenant B's window */
export function crossAppWindowName(hostApp: HostApp, host: string, tenant = ''): string {
  return [`${WINDOW_PREFIX}${hostApp}`, host, tenant].join(SEPARATOR);
}

function isCrossAppWindowName(name: string): boolean {
  return name.startsWith(WINDOW_PREFIX) && name.includes(SEPARATOR);
}

function windowNameOfHref(href: string, hostApp: HostApp): string {
  const url = new URL(href);
  return crossAppWindowName(hostApp, url.host, url.searchParams.get('tenant') ?? '');
}

/** props for an anchor that goes to the other host app */
export function crossAppLinkProps(href: string, hostApp: HostApp): { target: string } {
  return { target: windowNameOfHref(href, hostApp) };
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
  const name = anchor?.getAttribute('target') ?? '';
  if (!anchor || !name.startsWith(`${WINDOW_PREFIX}${LIVE_APP}${SEPARATOR}`)) return;
  if (focusOrOpenLiveWindow((anchor as HTMLAnchorElement).href, name)) event.preventDefault();
}

/**
 * call once at boot, before rendering: gives this top-level window its app name so links from the other app find it,
 * and makes links into the live window bring it forward. A window name of the other app (the tab was reused) is
 * replaced; a name of our own popups (D-Phone, embed owner) is kept.
 */
export function claimCrossAppWindow(hostApp: HostApp, tenant = '', win: Window = window): void {
  if (win.top !== win) return;
  if (!win.name || isCrossAppWindowName(win.name))
    win.name = crossAppWindowName(hostApp, win.location.host, tenant);
  win.document?.addEventListener('click', handleLiveWindowClick);
}
