const POLL_MS = 50;

/**
 * The heading that names the page in view: the one marked `data-page-heading`, or the `h1`. Pages kept mounted behind it
 * are hidden.
 */
function pageHeading(main: HTMLElement): HTMLElement | undefined {
  const visible = (selector: string) =>
    [...main.querySelectorAll<HTMLElement>(selector)].find(
      (heading) => heading.getClientRects().length > 0,
    );
  return visible('[data-page-heading]') ?? visible('h1');
}

/**
 * #1187 U7: after an in-place page change the keyboard continues at the new page's heading, so a screen reader says
 * which page it is. The element that had the focus may be gone, or on a page that was just hidden, and the new page may
 * still be loading: the content area holds the focus until the heading is there.
 */
export function focusPage(waitMs = 5_000): void {
  const until = performance.now() + waitMs;
  const again = () => {
    if (performance.now() < until) setTimeout(() => attempt(false), POLL_MS);
  };
  const attempt = (first: boolean) => {
    const focused = document.activeElement;
    const main = document.getElementById('dc-main');
    // the user, or the page itself, already moved on
    if (!first && focused && focused !== document.body && focused !== main) return;
    if (!main) return again();
    // a question comes first (it hides the page), or the new page placed the focus
    if (
      main.closest('[aria-hidden="true"], [inert]') ||
      (focused !== main && main.contains(focused)) ||
      focused?.closest('[role="dialog"], [role="alertdialog"]')
    )
      return;
    const heading = pageHeading(main);
    if (!heading) {
      if (focused !== main) main.focus({ preventScroll: true });
      return again();
    }
    if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1;
    // a page that stayed mounted keeps the place it was scrolled to
    heading.focus({ preventScroll: true });
  };
  // two frames: React Aria gives the focus back one frame after a dialog closes
  requestAnimationFrame(() => requestAnimationFrame(() => attempt(true)));
}
