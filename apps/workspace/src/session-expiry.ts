import { useEffect, useRef, useState } from 'react';

/**
 * #1187 U7.3 (ADR-026 point 4, ADR-041 point 3): the Workspace knows when the sign-in itself ends.
 *
 * Keycloak caps every refresh token at the end of the SSO session, so the token's own lifetime is the time left.
 * The lifetime (`exp - iat`) is counted from the moment this page received the token, so a wrong clock on the
 * computer does not move the deadline. The token stays in memory and is only read here, never trusted: the
 * identity provider decides what it accepts.
 */

export const SESSION_WARNING_MS = 15 * 60_000;
/**
 * every token refresh measures the same end again, some milliseconds apart; only a later end than this is a new one
 */
const EXTENDED_BY_AT_LEAST_MS = 60_000;

/** how long the refresh token lasts, or undefined when it does not say (opaque token, no expiry) */
export function refreshTokenLifetimeMs(refreshToken: string | undefined): number | undefined {
  const payload = refreshToken?.split('.')[1];
  if (!payload) return undefined;
  try {
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(
      atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')),
    ) as { exp?: unknown; iat?: unknown } | null;
    const { exp, iat } = claims ?? {};
    if (typeof exp !== 'number' || typeof iat !== 'number' || exp <= iat) return undefined;
    return (exp - iat) * 1000;
  } catch {
    return undefined;
  }
}

export function sessionEndsAt(
  refreshToken: string | undefined,
  receivedAt: number,
): number | undefined {
  const lifetime = refreshTokenLifetimeMs(refreshToken);
  return lifetime === undefined ? undefined : receivedAt + lifetime;
}

/** inside the last 15 minutes; once the session is over the sign-in notice takes over */
export function isSessionEnding(endsAt: number | undefined, now: number): boolean {
  return endsAt !== undefined && now < endsAt && endsAt - now <= SESSION_WARNING_MS;
}

export function wasSessionExtended(before: number | undefined, after: number | undefined): boolean {
  if (after === undefined) return false;
  return before === undefined || after - before >= EXTENDED_BY_AT_LEAST_MS;
}

export interface SessionDeadline {
  refreshToken: string | undefined;
  endsAt: number | undefined;
  /** this token moved the end forward: the idle timeout, which every refresh extends, and not the end itself */
  rolling: boolean;
}

export function nextDeadline(
  previous: SessionDeadline | undefined,
  refreshToken: string | undefined,
  now: number,
): SessionDeadline {
  if (previous && previous.refreshToken === refreshToken) return previous;
  const endsAt = sessionEndsAt(refreshToken, now);
  return {
    refreshToken,
    endsAt,
    rolling: previous?.endsAt !== undefined && wasSessionExtended(previous.endsAt, endsAt),
  };
}

/** the end of the sign-in while it is close (undefined the rest of the time) */
export function useSessionEnding(refreshToken: string | undefined): number | undefined {
  const deadline = useRef<SessionDeadline | undefined>(undefined);
  deadline.current = nextDeadline(deadline.current, refreshToken, Date.now());
  const { endsAt, rolling } = deadline.current;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (endsAt === undefined) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      const next = current < endsAt - SESSION_WARNING_MS ? endsAt - SESSION_WARNING_MS : endsAt;
      if (current < endsAt) timer = window.setTimeout(schedule, next - current);
    };
    schedule();
    // timers stop while the computer sleeps
    document.addEventListener('visibilitychange', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [endsAt]);
  return !rolling && isSessionEnding(endsAt, now) ? endsAt : undefined;
}
