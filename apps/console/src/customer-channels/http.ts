/**
 * #1095: the HTTP calls shared by the customer-channel clients (Web Chat, LINE, chat settings)
 *
 * tenant and actor come from the bearer token the gateway has verified; errors are `{ code, field? }`
 */
export class ChannelApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly field?: string,
  ) {
    super(code ?? `channel API failed with HTTP ${status}`);
    this.name = 'ChannelApiError';
  }
}

export interface ChannelHttpOptions {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}

export interface ChannelHttp {
  /** JSON call; `guard` rejects a response that does not have the documented shape */
  json<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    guard: (value: unknown) => value is T,
    body?: unknown,
  ): Promise<T>;
  /** sends raw bytes (an icon) and reads the JSON answer */
  bytes<T>(
    path: string,
    body: Blob,
    contentType: string,
    guard: (value: unknown) => value is T,
  ): Promise<T>;
  /** the image behind a bearer-protected URL, or null when the channel has none */
  blob(path: string): Promise<Blob | null>;
}

export function createChannelHttp(options: ChannelHttpOptions): ChannelHttp {
  const request = options.fetch ?? globalThis.fetch;
  const base = options.baseUrl.replace(/\/$/, '');
  const send = async (path: string, init: RequestInit & { headers?: Record<string, string> }) => {
    const token = options.accessToken();
    if (!token) throw new ChannelApiError(401, 'AUTHORIZATION_CONTEXT_UNAVAILABLE');
    const response = await request(`${base}${path}`, {
      cache: 'no-store',
      ...init,
      headers: { authorization: `Bearer ${token}`, ...init.headers },
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => undefined)) as
        { code?: string; field?: string } | undefined;
      throw new ChannelApiError(response.status, payload?.code, payload?.field);
    }
    return response;
  };
  const read = async <T>(response: Response, guard: (value: unknown) => value is T) => {
    const payload: unknown = await response.json().catch(() => undefined);
    if (!guard(payload)) throw new ChannelApiError(502, 'INVALID_RESPONSE');
    return payload;
  };
  return {
    async json(method, path, guard, body) {
      const response = await send(path, {
        method,
        ...(body !== undefined
          ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
          : {}),
      });
      return read(response, guard);
    },
    async bytes(path, body, contentType, guard) {
      return read(
        await send(path, { method: 'PUT', body, headers: { 'content-type': contentType } }),
        guard,
      );
    },
    async blob(path) {
      try {
        return await (await send(path, { method: 'GET', cache: 'default' })).blob();
      } catch (error) {
        if (error instanceof ChannelApiError && error.status === 404) return null;
        throw error;
      }
    },
  };
}

/**
 * Shares an icon between the list, the header and the card of a channel: one request per (id, version).
 * A failed read is not kept, so the next look asks again; an icon without a version is never kept.
 */
export function cachedIcons(
  read: (id: string, version: string | null) => Promise<Blob | null>,
  limit = 100,
): (id: string, version: string | null) => Promise<Blob | null> {
  const cache = new Map<string, Promise<Blob | null>>();
  return (id, version) => {
    if (!version) return read(id, version);
    const key = `${id}|${version}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const pending = read(id, version);
    cache.set(key, pending);
    if (cache.size > limit) cache.delete(cache.keys().next().value!);
    pending.catch(() => {
      if (cache.get(key) === pending) cache.delete(key);
    });
    return pending;
  };
}

export interface ChannelQueueOption {
  id: string;
  name: string;
  teamName: string | null;
}

export interface LastSaved {
  at: string;
  byName: string | null;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object';
export const nullableString = (value: unknown) => value === null || typeof value === 'string';
