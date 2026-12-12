/**
 * #1164 (ADR-040): what the signed-in user may do, from `GET /api/v1/me/capabilities`. `customerWork: false` means
 * the user has a Phone line only, so D-Phone shows no work card and does not ask for a work-session lease.
 * undefined = the server did not say (an older server without the route, an error, offline): the caller keeps the
 * work-session API's 404 AGENT_NOT_FOUND as the signal (lease-link.ts `agentNotFound`).
 * The same signal as the desktop app (apps/dphone-desktop/src/main/agent.ts).
 */
export type AuthorizedFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function serverCustomerWork(
  apiUrl: string,
  authorizedFetch: AuthorizedFetch,
): Promise<boolean | undefined> {
  const response = await authorizedFetch(new URL('/api/v1/me/capabilities', apiUrl).toString(), {
    headers: { accept: 'application/json' },
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const body = (await response.json().catch(() => undefined)) as
    { customerWork?: unknown } | undefined;
  return typeof body?.customerWork === 'boolean' ? body.customerWork : undefined;
}
