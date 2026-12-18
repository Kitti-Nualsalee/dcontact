/**
 * #1340: the renderer has no network access of its own (CSP), so the Agent API calls of the work session lease and the
 * Agent's state go through the main process, which adds the token. This gives them the shape of `fetch` that the
 * shared clients (`packages/agent-work`) expect.
 */
import type { ApiRequest, ApiResponse } from '../shared/bridge';

const NO_BODY = new Set([204, 205, 304]);

export type ApiSender = (request: ApiRequest) => Promise<ApiResponse | null>;

/** `apiUrl` may carry a path prefix (a gateway): the main process adds it back, so only what follows it is sent */
export function bridgeFetch(send: ApiSender, apiUrl = '') {
  const prefix = apiUrl ? new URL(apiUrl).pathname.replace(/\/$/, '') : '';
  return async (url: string, init: RequestInit): Promise<Response> => {
    // the main process talks to the configured server only: the path and query are all that is kept of the URL
    const parsed = new URL(url);
    const pathname =
      prefix && parsed.pathname.startsWith(`${prefix}/`)
        ? parsed.pathname.slice(prefix.length)
        : parsed.pathname;
    const result = await send({
      method: init.method ?? 'GET',
      path: `${pathname}${parsed.search}`,
      ...(init.headers ? { headers: init.headers as Record<string, string> } : {}),
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    });
    // signed out, or the server could not be reached: what a browser's fetch reports for a network failure
    if (!result || result.status === 0) throw new TypeError('API unreachable');
    return new Response(NO_BODY.has(result.status) ? null : result.body, {
      status: result.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}
