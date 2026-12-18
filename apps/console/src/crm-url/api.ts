/**
 * #1340 (B1): Console client of `/api/v1/tenant/crm-url`, the CRM page D-Phone desktop opens for a call.
 *
 * Tenant and actor come from the bearer token the gateway has verified. The API decides who may write on every
 * request; this page is for Admins only.
 */
import type { CrmUrlOpenOn } from '@d-contact/shared/src/crm-url.js';

export interface CrmUrlSettings {
  revision: number;
  /** empty = off */
  urlTemplate: string;
  openOn: CrmUrlOpenOn;
}

export interface CrmUrlView {
  settings: CrmUrlSettings;
  /** the origin the template points to; null while it is empty */
  origin: string | null;
  lastSaved: { at: string; byName: string | null } | null;
}

export interface CrmUrlSave {
  expectedRevision: number;
  urlTemplate: string;
  openOn: CrmUrlOpenOn;
}

export class CrmUrlApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly field?: string,
    readonly reason?: string,
  ) {
    super(`CRM URL API failed with HTTP ${status}`);
    this.name = 'CrmUrlApiError';
  }
}

export interface CrmUrlApi {
  read(signal?: AbortSignal): Promise<CrmUrlView>;
  save(body: CrmUrlSave): Promise<CrmUrlView>;
}

export function createCrmUrlApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): CrmUrlApi {
  const request = input.fetch ?? globalThis.fetch;
  const url = `${input.baseUrl.replace(/\/$/, '')}/api/v1/tenant/crm-url`;
  const call = async (init: RequestInit = {}): Promise<CrmUrlView> => {
    const token = input.accessToken();
    if (!token) throw new CrmUrlApiError(401);
    let response: Response;
    try {
      response = await request(url, {
        ...init,
        cache: 'no-store',
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new CrmUrlApiError(0);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: string; field?: string; reason?: string };
      } | null;
      throw new CrmUrlApiError(
        response.status,
        body?.error?.code,
        body?.error?.field,
        body?.error?.reason,
      );
    }
    return (await response.json()) as CrmUrlView;
  };
  return {
    read: (signal) => call({ signal }),
    save: (body) => call({ method: 'PUT', body: JSON.stringify(body) }),
  };
}
