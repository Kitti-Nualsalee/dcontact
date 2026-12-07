/**
 * Who a call is with and why (#1115): shown while it rings, in the call and at wrap-up. For a call the system makes
 * to the customer, SIP only shows "Callback", so the number comes from the Agent's snapshot; the name and the note
 * come from the callback or campaign record dialed on this phone. The server already hid what the team may not see
 * in those, and nothing else about the customer is read here.
 */
import type { AgentSnapshot } from './agent-api';
import type { CallPeer } from './call-log';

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

export function callContext(
  interaction: Interaction,
  dialed: Dialed | undefined,
  hiddenLabel: string,
): CallContext {
  const { caller } = interaction;
  let peer: CallPeer | undefined;
  if (interaction.outbound) {
    if (dialed) {
      const number = dialed.number ?? hiddenLabel;
      peer = dialed.name ? { number: dialed.number ?? '', name: dialed.name } : { number };
    } else if (caller) peer = { number: caller };
  }
  return {
    outbound: interaction.outbound,
    peer,
    queue: interaction.queue,
    campaign: dialed?.campaign ?? null,
    note: dialed?.note ?? null,
  };
}
