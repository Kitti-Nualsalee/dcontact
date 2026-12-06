import { AgentApiError } from './agent-api';
import type { MobileSession } from './session';

/** a fetch that adds the current access token and gives up after 10 seconds */
export function authorizedFetchFor(session: MobileSession) {
  return async (url: string, init: RequestInit) => {
    const token = await session.accessToken();
    if (!token) throw new AgentApiError(401, 'SIGNED_OUT');
    return fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
  };
}
