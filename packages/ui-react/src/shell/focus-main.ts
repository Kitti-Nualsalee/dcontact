/**
 * #1187 U7.2: after an in-place page change the keyboard continues at the new page's content. The element that had the
 * focus may be gone, or on a page that was just hidden, and the new page may still be loading its code.
 */
export function focusMain(waitMs = 5_000): void {
  const until = performance.now() + waitMs;
  const attempt = (first: boolean) => {
    const focused = document.activeElement;
    // the user, or the page itself, already moved on
    if (!first && focused && focused !== document.body) return;
    const main = document.getElementById('dc-main');
    if (!main) {
      if (performance.now() < until) setTimeout(() => attempt(false), 50);
      return;
    }
    // a question comes first (it hides the page), or the new page placed the focus
    if (
      main.closest('[aria-hidden="true"], [inert]') ||
      main.contains(focused) ||
      focused?.closest('[role="dialog"], [role="alertdialog"]')
    )
      return;
    main.focus();
  };
  // two frames: React Aria gives the focus back one frame after a dialog closes
  requestAnimationFrame(() => requestAnimationFrame(() => attempt(true)));
}
