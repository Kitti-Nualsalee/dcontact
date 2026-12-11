/**
 * #1112: whether the server has an Agent for the signed-in user. A user with a Phone number and no Agent (the
 * work-session API answers 404 AGENT_NOT_FOUND) has a Phone line only: D-Phone must not send them to Workspace.
 * The same signal as the mobile app (apps/dphone-mobile/src/lease-link.ts).
 */
export async function agentNotFound(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const body = (await response.json().catch(() => undefined)) as { code?: unknown } | undefined;
  return body?.code === 'AGENT_NOT_FOUND';
}

/** false only when the server says there is no Agent; any other answer or failure keeps the token's roles */
export async function serverHasAgent(
  apiUrl: string,
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean | undefined> {
  const response = await fetchFn(new URL('/api/v1/me/work-session', apiUrl), {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
  if (!response) return undefined;
  return (await agentNotFound(response)) ? false : response.ok ? true : undefined;
}
