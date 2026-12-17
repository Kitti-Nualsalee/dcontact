/**
 * #1158 (ADR-041 item 1): a link to the other host app opens in one named window per app and tenant,
 * instead of a new tab each time.
 *
 * - Console links reuse (and navigate) the one Console window.
 * - Workspace holds live work (call, lease), so a link into an existing Workspace window never navigates it: the link's
 *   URL is posted to it and Workspace switches view in place when it can. A Workspace window that does not exist
 *   yet is opened at the link.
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

/** the tenant of a D-Contact URL, by the apps' own rule: `?tenant=`, otherwise the first label of the host */
function tenantOf(url: URL): string {
  const query = url.searchParams.get('tenant')?.trim();
  if (query) return query;
  const [label] = url.hostname.split('.');
  return label && url.hostname.includes('.') && label !== 'www' ? label : '';
}

/** the same rule on both sides: the link's href and the page's own URL */
function windowNameOfHref(href: string, hostApp: HostApp): string {
  const url = new URL(href);
  return crossAppWindowName(hostApp, url.host, tenantOf(url));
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

/** the message a link sends to an existing Workspace window: the link's URL, so Workspace can switch view in place */
export const LIVE_WINDOW_MESSAGE = 'dcontact.live-window.open';
/** the live window's answer: it is a Workspace page and took the link (it may not have needed to change anything) */
export const LIVE_WINDOW_ACK = 'dcontact.live-window.ack';
/**
 * dispatched on the linking window once the Workspace window answered, so the app can say where Workspace is
 * (browsers do not bring another tab forward). No answer (the named window is on a sign-in page or elsewhere):
 * no event, so the app never claims Workspace got a link it did not.
 */
export const LIVE_WINDOW_FOCUSED_EVENT = 'dcontact:live-window-focused';

/** origins this window posted a link to and still waits an answer from */
const awaitingAck = new Set<string>();

/** #1187 U7.1: on an anchor, a link "back" to the live window rather than to one of its pages */
export const LIVE_WINDOW_RESUME = 'data-live-window-resume';

export type LiveWindowResult = 'opened' | 'existing' | 'blocked';

/**
 * open the Workspace window at `href` when there is none. An existing one is never navigated: it gets the link's
 * URL as a message (for its own origin only) and decides itself whether it can switch view in place.
 * `resume` asks an existing window to stay on the page it shows; the href is only for a window that is not open yet.
 * 'blocked' means the browser blocked the window, so the anchor's own navigation can run.
 */
export function focusOrOpenLiveWindow(
  href: string,
  name: string,
  resume = false,
): LiveWindowResult {
  const opened = window.open('', name);
  if (!opened) return 'blocked';
  let blank: boolean;
  try {
    // a window this call just created is about:blank on our origin; an existing Workspace page is cross-origin
    blank = opened.location.href === 'about:blank';
  } catch {
    blank = false;
  }
  if (blank) opened.location.href = href;
  else {
    const origin = new URL(href).origin;
    awaitingAck.add(origin);
    opened.postMessage({ type: LIVE_WINDOW_MESSAGE, href, ...(resume ? { resume } : {}) }, origin);
  }
  opened.focus();
  return blank ? 'opened' : 'existing';
}

/** a plain left click on a link into the live window: hand the link to that window instead of navigating it */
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
  const resume = anchor.hasAttribute(LIVE_WINDOW_RESUME);
  if (focusOrOpenLiveWindow((anchor as HTMLAnchorElement).href, name, resume) !== 'blocked')
    event.preventDefault();
}

/** in the linking window: the live window's answer, only from an origin this window posted a link to */
export function handleLiveWindowAck(event: Pick<MessageEvent, 'origin' | 'data'>): void {
  const data = event.data as { type?: unknown } | null;
  if (!data || data.type !== LIVE_WINDOW_ACK || !awaitingAck.delete(event.origin)) return;
  window.dispatchEvent(new CustomEvent(LIVE_WINDOW_FOCUSED_EVENT));
}

/** the origin of a configured app URL, or undefined when it is missing or not a URL (then no link is accepted) */
export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * in the live window: a link URL sent by the other app, accepted only from `allowedOrigin` (see `originOf`) and only
 * for this window's own origin. Returns the URL for the app to act on, or undefined to ignore the message.
 */
export function liveWindowLinkOf(
  event: Pick<MessageEvent, 'origin' | 'data'>,
  allowedOrigin: string | undefined,
  ownOrigin: string,
): URL | undefined {
  if (!allowedOrigin || event.origin !== allowedOrigin) return undefined;
  const data = event.data as { type?: unknown; href?: unknown } | null;
  if (!data || data.type !== LIVE_WINDOW_MESSAGE || typeof data.href !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(data.href);
  } catch {
    return undefined;
  }
  return url.origin === ownOrigin ? url : undefined;
}

/** whether an accepted link message only brings the window forward, leaving its page as it is */
export function isLiveWindowResume(event: Pick<MessageEvent, 'data'>): boolean {
  return (event.data as { resume?: unknown } | null)?.resume === true;
}

/**
 * call once at boot, before rendering: gives this top-level window its app name so links from the other app find it,
 * and makes links into the live window bring it forward. A window name of the other app (the tab was reused) is
 * replaced; a name of our own popups (D-Phone, embed owner) is kept.
 */
export function claimCrossAppWindow(hostApp: HostApp, win: Window = window): void {
  if (win.top !== win) return;
  if (!win.name || isCrossAppWindowName(win.name))
    win.name = windowNameOfHref(win.location.href, hostApp);
  // capture phase: react-aria links stop the click from bubbling to the document, so a bubble listener never runs
  // and the browser navigates (reloads) the named Workspace window instead
  win.document?.addEventListener('click', handleLiveWindowClick, true);
  win.addEventListener?.('message', handleLiveWindowAck);
}
