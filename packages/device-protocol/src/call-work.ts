/**
 * What a voice flow gathered from the customer before the call reached the Agent (#1248), read from the Agent
 * snapshot (`interaction.flowData`). Shared by the desktop and mobile D-Phone. The server leaves out sensitive answers
 * and those the flow author did not mark to show; the phone keeps none of it after the call.
 */
import { cleanPeerText } from './call-log.js';

export interface FlowDataItem {
  key: string;
  label: string;
  value: string;
}

/** the customer types some of these values: a bound keeps a broken answer from filling the phone */
export const FLOW_DATA_LIMIT = 20;
const LABEL_MAX = 80;
const VALUE_MAX = 200;

/** entries the phone cannot show are left out; an older server sends none */
export function parseFlowData(value: unknown): FlowDataItem[] {
  if (!Array.isArray(value)) return [];
  const items: FlowDataItem[] = [];
  for (const entry of value as unknown[]) {
    const item = (entry ?? {}) as { key?: unknown; label?: unknown; value?: unknown };
    if (typeof item.key !== 'string' || items.some(({ key }) => key === item.key)) continue;
    if (!['string', 'number', 'boolean'].includes(typeof item.value)) continue;
    const text = cleanPeerText(String(item.value), VALUE_MAX + 1);
    if (!text) continue;
    // a cut answer says so: it must not be read as the whole one
    const shown =
      Array.from(text).length > VALUE_MAX
        ? `${Array.from(text).slice(0, VALUE_MAX).join('')}…`
        : text;
    const label = typeof item.label === 'string' ? cleanPeerText(item.label, LABEL_MAX) : undefined;
    items.push({ key: item.key, label: label ?? item.key, value: shown });
    if (items.length === FLOW_DATA_LIMIT) break;
  }
  return items;
}

/**
 * The name the server gives SIP for both directions of a Phone call (#1112, `phone-inbound.ts` and
 * `phone-call-dispatcher.ts`). Such a call is the user's own: customer work that arrives meanwhile is not about it.
 */
export const PHONE_LEG_NAME = 'Phone';

export interface CallWork {
  interactionId: string;
  /** which offer of the work this is (its expiry); null once answered */
  offer: string | null;
  flowData: FlowDataItem[];
}

/**
 * The incoming customer call in an Agent snapshot, or null when there is none. An Agent has one at a time, and the
 * server rings no Phone call while there is one. The number SIP shows cannot be compared with the caller: the leg
 * of an offer to the Agent does not carry the customer's number.
 */
export function incomingCallWork(snapshot: unknown): CallWork | null {
  const work = (
    snapshot as {
      interaction?: {
        id?: unknown;
        state?: unknown;
        direction?: unknown;
        offerExpiresAt?: unknown;
        flowData?: unknown;
      } | null;
    } | null
  )?.interaction;
  if (!work || typeof work.id !== 'string' || work.direction !== 'INBOUND') return null;
  if (work.state !== 'ASSIGNED' && work.state !== 'ACTIVE') return null;
  return {
    interactionId: work.id,
    offer:
      work.state === 'ASSIGNED' && typeof work.offerExpiresAt === 'string'
        ? work.offerExpiresAt
        : null,
    flowData: parseFlowData(work.flowData),
  };
}

type Offered = Pick<CallWork, 'interactionId' | 'offer'>;

/**
 * Whether the work read belongs to the call that just ended here, so it says nothing about the one ringing now. A
 * customer nobody answered keeps the same work and may be offered to the same Agent again: that is a new offer.
 */
export function isEndedWork(work: Offered, ended: Offered | undefined): boolean {
  return (
    ended?.interactionId === work.interactionId &&
    (work.offer === null || work.offer === ended.offer)
  );
}
