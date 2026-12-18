import type { CrmMoment, CrmOpenResult } from '../shared/bridge';
import { forwardApi } from './agent';

/**
 * #1340 (B1, ADR-039 item 10): opens the CRM page of a call in the system browser.
 *
 * The server renders the URL (it alone knows the tenant's template and the privacy rules) and says where it points;
 * this side only opens an https URL on exactly that origin, and only once per call. Customer values are in the URL, so
 * nothing here logs or stores it.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REMEMBERED = 200;

/** the calls whose page was opened; kept for the life of the app, so a reconnect or a re-read opens nothing twice */
export class CrmOpenedCalls {
  private readonly ids = new Set<string>();

  has(interactionId: string): boolean {
    return this.ids.has(interactionId);
  }

  add(interactionId: string): void {
    this.ids.add(interactionId);
    if (this.ids.size > MAX_REMEMBERED) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
  }
}

/** an https URL on exactly the origin the server named; anything else is not opened */
export function openableCrmUrl(url: unknown, origin: unknown): string | undefined {
  if (typeof url !== 'string' || typeof origin !== 'string') return undefined;
  try {
    const target = new URL(url);
    const expected = new URL(origin);
    if (target.protocol !== 'https:' || expected.protocol !== 'https:') return undefined;
    if (expected.origin !== origin || target.origin !== origin) return undefined;
    if (target.username || target.password) return undefined;
    return target.href;
  } catch {
    return undefined;
  }
}

const KNOWN = new Set(['off', 'later', 'embedded', 'no_identifier']);

export async function openCrmPage(
  deps: {
    apiUrl: string;
    accessToken: string;
    opened: CrmOpenedCalls;
    openExternal(url: string): Promise<void>;
    fetchFn?: typeof fetch;
  },
  request: { interactionId: unknown; moment: unknown },
): Promise<CrmOpenResult> {
  const { interactionId, moment } = request;
  if (typeof interactionId !== 'string' || !UUID.test(interactionId)) return 'FAILED';
  if (moment !== 'RINGING' && moment !== 'ANSWERED') return 'FAILED';
  if (deps.opened.has(interactionId)) return 'ALREADY_OPENED';
  const response = await forwardApi(
    deps.apiUrl,
    deps.accessToken,
    {
      method: 'POST',
      path: '/api/v1/workspace/agent/crm-screen-pop',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interactionId, moment: moment satisfies CrmMoment }),
    },
    deps.fetchFn,
  );
  if (response.status !== 200) return 'FAILED';
  let body: { status?: unknown; url?: unknown; origin?: unknown };
  try {
    body = JSON.parse(response.body) as typeof body;
  } catch {
    return 'FAILED';
  }
  if (typeof body.status === 'string' && KNOWN.has(body.status)) {
    return body.status.toUpperCase() as CrmOpenResult;
  }
  if (body.status !== 'open') return 'FAILED';
  const target = openableCrmUrl(body.url, body.origin);
  if (!target) return 'FAILED';
  try {
    await deps.openExternal(target);
  } catch {
    return 'FAILED';
  }
  deps.opened.add(interactionId);
  return 'OPENED';
}
