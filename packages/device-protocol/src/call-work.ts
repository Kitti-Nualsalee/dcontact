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
    const shown = cleanPeerText(String(item.value), VALUE_MAX);
    if (!shown) continue;
    const label = typeof item.label === 'string' ? cleanPeerText(item.label, LABEL_MAX) : undefined;
    items.push({ key: item.key, label: label ?? item.key, value: shown });
    if (items.length === FLOW_DATA_LIMIT) break;
  }
  return items;
}

/** the same line in national and international form (0812345678, +66812345678) */
export function sameNumber(left: string, right: string): boolean {
  const a = left.replace(/\D/g, '');
  const b = right.replace(/\D/g, '');
  if (!a || !b) return false;
  return a === b || (a.length >= 9 && b.length >= 9 && a.slice(-9) === b.slice(-9));
}

export interface CallWork {
  interactionId: string;
  flowData: FlowDataItem[];
}

/**
 * The incoming customer call in an Agent snapshot, or null when it has none for a call from `sipNumber`. A Phone call
 * (#1112) can ring while customer work is in hand, so a number that differs from the caller of the work is no match;
 * a number that either side does not give cannot be compared and does not rule the work out.
 */
export function incomingCallWork(snapshot: unknown, sipNumber: string): CallWork | null {
  const work = (
    snapshot as {
      interaction?: {
        id?: unknown;
        state?: unknown;
        direction?: unknown;
        caller?: unknown;
        flowData?: unknown;
      } | null;
    } | null
  )?.interaction;
  if (!work || typeof work.id !== 'string') return null;
  if (work.direction !== 'INBOUND' || (work.state !== 'ASSIGNED' && work.state !== 'ACTIVE'))
    return null;
  const caller = typeof work.caller === 'string' ? work.caller : '';
  if (/\d/.test(caller) && /\d/.test(sipNumber) && !sameNumber(caller, sipNumber)) return null;
  return { interactionId: work.id, flowData: parseFlowData(work.flowData) };
}
