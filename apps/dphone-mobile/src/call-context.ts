/**
 * Who a call is with and why (#1115): shown while it rings, in the call and at wrap-up. For a call the system makes
 * to the customer, SIP only shows "Callback", so the number comes from the Agent's snapshot; the name and the note
 * come from the callback or campaign record dialed on this phone. The server already hid what the team may not see
 * in those. Where the tenant allows it, the customer linked to the work item comes from Cus360 (`customer-api.ts`).
 */
import type { AgentSnapshot } from './agent-api';
import type { CallCustomer } from './customer-api';
import type { CallPeer, CallPhase } from '../../../packages/device-protocol/src/call-log';
import {
  isEndedWork,
  type CallWork,
  type FlowDataItem,
} from '../../../packages/device-protocol/src/call-work';

type Interaction = NonNullable<AgentSnapshot['interaction']>;

/** what this phone asked the system to call */
export interface Dialed {
  source: 'callback' | 'preview';
  at: number;
  name: string | null;
  /** null when the team may not see it */
  number: string | null;
  note: string | null;
  campaign: string | null;
}

export interface CallContext {
  outbound: boolean;
  /** undefined = use what SIP shows */
  peer: CallPeer | undefined;
  queue: string | null;
  campaign: string | null;
  note: string | null;
  /** #1248 what the customer told the voice flow, in the order the flow author gave */
  flowData: readonly FlowDataItem[];
  /** the Cus360 customer linked to the work item, when the phone may read it */
  customer: { name: string; company: string | null } | null;
}

/** a dial that has not become a call by then never will */
export const DIAL_WINDOW_MS = 120_000;

/** the same line in national and international form (0812345678, +66812345678) */
export function sameNumber(left: string, right: string): boolean {
  const a = left.replace(/\D/g, '');
  const b = right.replace(/\D/g, '');
  if (!a || !b) return false;
  return a === b || (a.length >= 9 && b.length >= 9 && a.slice(-9) === b.slice(-9));
}

/** the call in hand is the one this phone dialed: another call must never show this customer */
export function isDialed(dialed: Dialed, interaction: Interaction, now: number): boolean {
  return (
    interaction.state !== 'WRAPUP' &&
    interaction.outbound &&
    interaction.callback === (dialed.source === 'callback') &&
    now - dialed.at <= DIAL_WINDOW_MS &&
    (dialed.number === null ||
      (interaction.caller !== null && sameNumber(dialed.number, interaction.caller)))
  );
}

const dialedPeer = (dialed: Dialed, hiddenLabel: string): CallPeer =>
  dialed.name
    ? { number: dialed.number ?? '', name: dialed.name }
    : { number: dialed.number ?? hiddenLabel };

/** the name the server gives SIP for the leg to the Agent of a call it makes (`managed-voice-adapter.ts`) */
const SYSTEM_CALL_NAME = 'Callback';

/** ringing after a dial here, before the snapshot has the call: the same customer, so a hidden number stays hidden */
export function ringingContext(
  sip: CallPeer | undefined,
  dialed: Dialed | undefined,
  hiddenLabel: string,
  now: number,
): CallContext | undefined {
  if (!sip || !dialed || sip.name !== SYSTEM_CALL_NAME) return undefined;
  if (now - dialed.at > DIAL_WINDOW_MS) return undefined;
  if (dialed.number !== null && !sameNumber(dialed.number, sip.number)) return undefined;
  return {
    outbound: true,
    peer: dialedPeer(dialed, hiddenLabel),
    queue: null,
    campaign: dialed.campaign,
    note: dialed.note,
    flowData: [],
    customer: null,
  };
}

type Offer = Pick<CallWork, 'interactionId' | 'offer'>;

/** ties dials and phone calls to the Agent's interactions, so no customer shows on another call */
export class CallMatcher {
  private bound: { id: string; dialed: Dialed } | undefined;
  private current: Offer | undefined;
  private ended: Offer | undefined;

  /** safe to repeat with the same input (it runs on render) */
  update(
    call: CallPhase,
    interaction: Interaction | null | undefined,
    dialed: Dialed | undefined,
    now: number,
  ): { dialed: Dialed | undefined; fresh: boolean; unused: Dialed | undefined } {
    if (call === 'IDLE' && this.current) {
      this.ended = this.current;
      this.current = undefined;
    }
    // a snapshot that still has the phone call before this one says nothing about this one
    const offered = interaction && { interactionId: interaction.id, offer: interaction.offer };
    const same = !!offered && this.current?.interactionId === offered.interactionId;
    const fresh =
      !!offered && interaction.state !== 'WRAPUP' && (same || !isEndedWork(offered, this.ended));
    // once answered the snapshot names no offer: the one that rang is kept
    if (fresh && call !== 'IDLE' && (!same || offered.offer)) this.current = offered;
    // one dial makes one call
    if (
      fresh &&
      dialed &&
      this.bound?.dialed !== dialed &&
      this.bound?.id !== interaction.id &&
      isDialed(dialed, interaction, now)
    )
      this.bound = { id: interaction.id, dialed };
    return {
      dialed: interaction && this.bound?.id === interaction.id ? this.bound.dialed : undefined,
      fresh,
      unused: this.bound?.dialed === dialed ? undefined : dialed,
    };
  }
}

export function callContext(
  interaction: Interaction,
  dialed: Dialed | undefined,
  hiddenLabel: string,
  customer?: CallCustomer,
): CallContext {
  const { caller } = interaction;
  let peer: CallPeer | undefined;
  if (interaction.outbound) {
    if (dialed) peer = dialedPeer(dialed, hiddenLabel);
    // the server leaves out a number the team may not see
    else peer = { number: caller ?? hiddenLabel };
  }
  return {
    outbound: interaction.outbound,
    peer,
    queue: interaction.queue,
    campaign: dialed?.campaign ?? null,
    note: dialed?.note ?? null,
    flowData: interaction.flowData,
    customer:
      customer?.status === 'linked' ? { name: customer.name, company: customer.company } : null,
  };
}
