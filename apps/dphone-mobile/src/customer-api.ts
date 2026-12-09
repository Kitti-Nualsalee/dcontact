/**
 * The customer of the call in hand (#1115): read only, from the Cus360 work API, for the Agent's own work item.
 * The server allows it only where the tenant turned it on and only for this phone's lease; anything else reads as
 * "unavailable" and the call screen simply shows what it showed before. Nothing is kept after the read.
 */
import { AgentApiError, type AgentApiOptions } from './agent-api';

export type CallCustomer =
  | { status: 'linked'; name: string; company: string | null }
  | { status: 'unlinked' }
  | { status: 'unavailable' };

const NAME_MAX = 200;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, NAME_MAX) : null;

export function parseCustomer(value: unknown): CallCustomer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'unavailable' };
  const body = value as { state?: unknown; contact?: unknown };
  if (body.state === 'UNLINKED') return { status: 'unlinked' };
  if (body.state !== 'LINKED' || !body.contact || typeof body.contact !== 'object')
    return { status: 'unavailable' };
  const contact = body.contact as { displayName?: unknown; company?: unknown };
  const name = text(contact.displayName);
  return name ? { status: 'linked', name, company: text(contact.company) } : { status: 'unlinked' };
}

/** the server asks the phone to prove its sign-in again before the first read of a work item */
const REAUTH = new Set(['REAUTH_REQUIRED', 'WORK_REAUTH_REQUIRED']);

export function createCustomerApi(options: AgentApiOptions) {
  const base = options.apiUrl.replace(/\/$/, '');
  const request = async (path: string, leaseId: string, init: RequestInit = {}) => {
    const response = await options.authorizedFetch(`${base}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        'x-work-session-lease-id': leaseId,
        ...(init.headers as Record<string, string>),
      },
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = (body as { code?: unknown } | undefined)?.code;
      throw new AgentApiError(response.status, typeof code === 'string' ? code : 'REQUEST_FAILED');
    }
    return body;
  };
  return {
    /** never throws: a customer the phone may not read is "unavailable" */
    async customer(interactionId: string, leaseId: string): Promise<CallCustomer> {
      const path = `/api/v1/customer-360/work/${encodeURIComponent(interactionId)}`;
      const read = () => request(`${path}/customer`, leaseId);
      try {
        try {
          return parseCustomer(await read());
        } catch (error) {
          if (!(error instanceof AgentApiError) || error.status !== 401 || !REAUTH.has(error.code))
            throw error;
          await request(`${path}/reauthenticate`, leaseId, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          return parseCustomer(await read());
        }
      } catch {
        return { status: 'unavailable' };
      }
    },
  };
}
