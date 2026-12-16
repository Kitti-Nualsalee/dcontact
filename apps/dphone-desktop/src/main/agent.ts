import { incomingCallWork, type CallWork } from '@d-contact/device-protocol/call-work';

/**
 * #1112: whether the server has an Agent for the signed-in user. A user with a Phone number and no Agent has a Phone
 * line only: D-Phone must not send them to Workspace.
 * #1164: the server says so in `GET /api/v1/me/capabilities` (`customerWork`). An older server without that route
 * answers 404 there, and then the work-session API's 404 AGENT_NOT_FOUND is the signal, as before.
 * The same signal as the mobile app (apps/dphone-mobile/src/capabilities.ts).
 */
export async function agentNotFound(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const body = (await response.json().catch(() => undefined)) as { code?: unknown } | undefined;
  return body?.code === 'AGENT_NOT_FOUND';
}

/** `customerWork` of the capabilities answer, or undefined when the server did not give one */
export async function customerWorkOf(response: Response): Promise<boolean | undefined> {
  if (!response.ok) return undefined;
  const body = (await response.json().catch(() => undefined)) as
    { customerWork?: unknown } | undefined;
  return typeof body?.customerWork === 'boolean' ? body.customerWork : undefined;
}

/** false only when the server says there is no Agent; any other answer or failure keeps the token's roles */
export async function serverHasAgent(
  apiUrl: string,
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean | undefined> {
  const get = (path: string) =>
    fetchFn(new URL(path, apiUrl), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  const capabilities = await get('/api/v1/me/capabilities');
  if (!capabilities) return undefined;
  if (capabilities.status !== 404) return customerWorkOf(capabilities);
  const response = await get('/api/v1/me/work-session');
  if (!response) return undefined;
  return (await agentNotFound(response)) ? false : response.ok ? true : undefined;
}

/**
 * #1248: the customer work of the incoming call, with what the voice flow gathered. Only adds to the call screen: any
 * failure is "nothing yet", never an error the Agent has to act on.
 */
export async function readCallWork(
  apiUrl: string,
  accessToken: string,
  sipNumber: string,
  fetchFn: typeof fetch = fetch,
): Promise<CallWork | null> {
  try {
    const response = await fetchFn(new URL('/api/v1/workspace/agent/snapshot', apiUrl), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok ? incomingCallWork(await response.json(), sipNumber) : null;
  } catch {
    return null;
  }
}
