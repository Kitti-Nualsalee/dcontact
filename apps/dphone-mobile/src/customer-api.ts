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

/**
 * Worth one more try a moment later: the phone's work socket has not bound Cus360 to the lease yet (it does on
 * connect and on every token refresh; the app never re-authenticates over HTTP, which would move that binding),
 * or the work item or server was busy.
 */
const RETRY = new Set([401, 409, 503]);
export const RETRY_AFTER_MS = 3_000;

export function createCustomerApi(
  options: AgentApiOptions & { wait?: (ms: number) => Promise<void> },
) {
  const base = options.apiUrl.replace(/\/$/, '');
  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const read = async (interactionId: string, leaseId: string) => {
    const response = await options.authorizedFetch(
      `${base}/api/v1/customer-360/work/${encodeURIComponent(interactionId)}/customer`,
      { headers: { accept: 'application/json', 'x-work-session-lease-id': leaseId } },
    );
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = (body as { code?: unknown } | undefined)?.code;
      throw new AgentApiError(response.status, typeof code === 'string' ? code : 'REQUEST_FAILED');
    }
    return parseCustomer(body);
  };
  return {
    /** never throws: a customer the phone may not read is "unavailable" */
    async customer(interactionId: string, leaseId: string): Promise<CallCustomer> {
      try {
        try {
          return await read(interactionId, leaseId);
        } catch (error) {
          if (!(error instanceof AgentApiError) || !RETRY.has(error.status)) throw error;
          await wait(RETRY_AFTER_MS);
          return await read(interactionId, leaseId);
        }
      } catch {
        return { status: 'unavailable' };
      }
    },
  };
}
