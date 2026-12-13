import { useEffect, useState } from 'react';

/**
 * #1184 U4.1 (ADR-026 point 5): the Workspace learns that a new build was deployed by reading its own
 * document again and comparing the entry module with the one this page loaded. A build changes the hashed
 * file name of the entry, so nothing else (no API, no build argument) has to carry a version.
 */

const MODULE_SCRIPT = /<script\b[^>]*\btype=["']module["'][^>]*>/gi;
const SRC = /\bsrc=["']([^"']+)["']/i;
const DEV_CLIENT = '/@vite/client';

/** the entry module named by a document's HTML; undefined when it has none */
export function entryScriptOf(html: string, base: string): string | undefined {
  for (const tag of html.match(MODULE_SCRIPT) ?? []) {
    const src = SRC.exec(tag)?.[1];
    if (!src) continue;
    const url = new URL(src, base);
    if (url.pathname.endsWith(DEV_CLIENT)) continue;
    return url.pathname;
  }
  return undefined;
}

/** the entry module of the page that is running */
export function loadedEntryScript(doc: Document): string | undefined {
  return entryScriptOf(
    Array.from(doc.querySelectorAll('script[type="module"][src]'))
      .map((script) => script.outerHTML)
      .join(''),
    doc.baseURI,
  );
}

/** a new build is out when both documents name an entry and the entries differ */
export function isNewBuild(loaded: string | undefined, served: string | undefined): boolean {
  return Boolean(loaded && served && loaded !== served);
}

export const VERSION_CHECK_FIRST_MS = 60_000;
export const VERSION_CHECK_EVERY_MS = 5 * 60_000;

/**
 * true once the server serves a build other than the one on screen; checks a minute after the page loads,
 * then every five minutes and whenever the tab comes back into view. A failed check says nothing.
 */
export function useNewBuild(enabled: boolean): boolean {
  const [newBuild, setNewBuild] = useState(false);
  useEffect(() => {
    if (!enabled || newBuild) return;
    const loaded = loadedEntryScript(document);
    if (!loaded) return;
    let stopped = false;
    const check = async () => {
      try {
        const response = await fetch(window.location.pathname, {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { Accept: 'text/html' },
        });
        if (!response.ok) return;
        const served = entryScriptOf(await response.text(), window.location.href);
        if (!stopped && isNewBuild(loaded, served)) setNewBuild(true);
      } catch {
        // offline or the server is restarting: the next check decides
      }
    };
    const first = window.setTimeout(() => void check(), VERSION_CHECK_FIRST_MS);
    const every = window.setInterval(() => void check(), VERSION_CHECK_EVERY_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(first);
      window.clearInterval(every);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, newBuild]);
  return newBuild;
}
