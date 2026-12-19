import { incomingCallWork, type CallWork } from '@d-contact/device-protocol/call-work';
import type { ApiRequest, ApiResponse } from '../shared/bridge';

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
  fetchFn: typeof fetch = fetch,
): Promise<CallWork | null> {
  try {
    const response = await fetchFn(new URL('/api/v1/workspace/agent/snapshot', apiUrl), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok ? incomingCallWork(await response.json()) : null;
  } catch {
    return null;
  }
}

/**
 * #1340: what the renderer may ask the API for on the Agent's behalf (the work session lease, the Agent's state,
 * wrap-up): only these routes with only the methods each needs, and only the headers the Agent API reads. The main
 * process adds the access token, so these calls need no network access in the page (the page can still ask for an
 * access token for the Hub handshake; this is not what keeps it from the API).
 */
const API_ROUTES: { methods: readonly string[]; path: RegExp }[] = [
  { methods: ['GET', 'POST', 'DELETE'], path: /^\/api\/v1\/me\/work-session$/ },
  { methods: ['POST'], path: /^\/api\/v1\/me\/work-session\/takeover$/ },
  {
    methods: ['GET'],
    path: /^\/api\/v1\/workspace\/agent\/(snapshot|not-ready-reasons|webchat)$/,
  },
  { methods: ['POST'], path: /^\/api\/v1\/workspace\/agent\/availability$/ },
  // #1340 (B1): the CRM page of one call, rendered by the server under the privacy rules
  { methods: ['POST'], path: /^\/api\/v1\/workspace\/agent\/crm-screen-pop$/ },
  { methods: ['PUT'], path: /^\/api\/v1\/workspace\/agent\/voice-devices\/active$/ },
  {
    methods: ['POST'],
    path: /^\/api\/v1\/workspace\/agent\/interactions\/[A-Za-z0-9-]+\/(wrapup|wrapup-v1)$/,
  },
  {
    methods: ['GET'],
    path: /^\/api\/v1\/workspace\/agent\/interactions\/[A-Za-z0-9-]+\/dispositions$/,
  },
];
const API_HEADERS = new Set(['accept', 'content-type', 'x-work-session-lease-id']);
const API_BODY_MAX = 64 * 1024;

export function apiRequestAllowed(request: ApiRequest): boolean {
  if (typeof request.method !== 'string' || typeof request.path !== 'string') return false;
  if (request.path.length > 512) return false;
  const pathname = request.path.split('?')[0] ?? '';
  if (
    !API_ROUTES.some((route) => route.methods.includes(request.method) && route.path.test(pathname))
  )
    return false;
  if (
    request.body !== undefined &&
    (typeof request.body !== 'string' || request.body.length > API_BODY_MAX)
  )
    return false;
  return Object.keys(request.headers ?? {}).every((name) => API_HEADERS.has(name.toLowerCase()));
}

/** `request.path` is relative to the API root; a path prefix of `apiUrl` (a gateway) is kept */
export async function forwardApi(
  apiUrl: string,
  accessToken: string,
  request: ApiRequest,
  fetchFn: typeof fetch = fetch,
): Promise<ApiResponse> {
  if (!apiRequestAllowed(request)) return { status: 400, body: '' };
  try {
    const response = await fetchFn(`${apiUrl.replace(/\/$/, '')}${request.path}`, {
      method: request.method,
      headers: { ...request.headers, authorization: `Bearer ${accessToken}` },
      ...(request.body === undefined ? {} : { body: request.body }),
      // the token must not follow a redirect to another host
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: response.status === 204 ? '' : await response.text() };
  } catch {
    // the renderer sees an unreachable server as a failed fetch, like any browser would
    return { status: 0, body: '' };
  }
}
