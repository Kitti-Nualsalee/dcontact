/**
 * Calls this phone rang for, kept on the phone only (#1113). The device protocol does not carry call history, so
 * the app records what it saw: a call starts when it rings, is answered when it becomes active and ends at idle.
 * A call the Agent turned down (here or from Workspace) is declined, not missed: the owner chose on 3 December 2569
 * to keep it out of the missed count and the Phone tab badge.
 * Entries hold the caller as SIP showed it; they stay in the encrypted store and go away on sign-out.
 */
export type CallPhase = 'IDLE' | 'RINGING' | 'ACTIVE';

export interface CallPeer {
  number: string;
  name?: string;
  /** #1359: the user dialled this call; the phone rings only to connect their own leg */
  outgoing?: boolean;
}

export interface CallRecord {
  /** when the phone started ringing, ms since epoch */
  at: number;
  number: string;
  name?: string;
  answered: boolean;
  /** turned down by the Agent while ringing; only set when true */
  declined?: true;
  /** #1359: the Agent dialled it, so it is never incoming or missed */
  outgoing?: true;
  /** talk time; 0 when not answered. For an outgoing call: how long this phone's line was up */
  seconds: number;
}

export const CALL_LOG_LIMIT = 25;

/** SIP display values come from the caller: keep them short and printable */
export function cleanPeerText(value: string | undefined, max = 40): string | undefined {
  if (!value) return undefined;
  const kept: string[] = [];
  let marks = 0;
  for (const char of Array.from(value)) {
    if (/\p{C}/u.test(char)) continue;
    // at most two combining marks per letter (Thai needs two; a pile of them draws over other lines)
    marks = /\p{M}/u.test(char) ? marks + 1 : 0;
    if (marks > 2) continue;
    kept.push(char);
  }
  // cut by code point, never inside a surrogate pair
  const cleaned = kept.join('').trim();
  return Array.from(cleaned).slice(0, max).join('') || undefined;
}

/**
 * The name the server gives SIP for both directions of a Phone call (#1112, `phone-inbound.ts` and
 * `phone-call-dispatcher.ts`). Such a call is the user's own: customer work that arrives meanwhile is not about it.
 * It marks the kind of call and says nothing about who is on it, so it is never shown as a name.
 */
const PHONE_LEG_NAME = 'Phone';
/**
 * #1359: the Agent leg of a call the Agent dialled carries this SIP header, and the display name `Outbound` that is
 * never shown (`freeswitch-command-adapter.ts`). The header tells the direction: a name can come from a trunk caller,
 * while FreeSWITCH passes on only `X-` and `P-` headers of a caller, so this one can only be set by the server.
 */
export const OUTBOUND_CALL_HEADER = 'DContact-Outbound';
const OUTBOUND_LEG_NAME = 'Outbound';

/** who SIP says is on the call, and whether it is one of the user's own Phone number */
export function sipCaller(
  user: string | undefined,
  displayName: string | undefined,
  outboundHeader?: string,
): { peer: CallPeer; phone: boolean } {
  // withheld: no number to show or keep in the call history
  const number = /^anonymous$/i.test(user ?? '') ? '' : (cleanPeerText(user, 32) ?? '');
  const name = cleanPeerText(displayName);
  const phone = name === PHONE_LEG_NAME;
  // many trunks repeat the number as the display name: show it once
  const outgoing = outboundHeader === 'true';
  const marker = outgoing && name === OUTBOUND_LEG_NAME;
  const named = name && !phone && !marker && name !== number && !/^anonymous$/i.test(name);
  return {
    peer: { number, ...(named ? { name } : {}), ...(outgoing ? { outgoing } : {}) },
    phone,
  };
}

export class CallTracker {
  private current: { at: number; peer: CallPeer; answeredAt?: number; declined?: true } | undefined;

  /** the ringing call is being rejected by this phone (a local or Workspace decline) */
  markDeclined(): void {
    if (this.current && this.current.answeredAt === undefined) this.current.declined = true;
  }

  /** feeds each call state change; returns the finished call when one ends */
  observe(phase: CallPhase, now: number, peer?: CallPeer): CallRecord | undefined {
    if (phase === 'RINGING') {
      if (!this.current) this.current = { at: now, peer: peer ?? { number: '' } };
      return undefined;
    }
    if (phase === 'ACTIVE') {
      this.current ??= { at: now, peer: peer ?? { number: '' } };
      this.current.answeredAt ??= now;
      return undefined;
    }
    const finished = this.current;
    this.current = undefined;
    if (!finished) return undefined;
    const answered = finished.answeredAt !== undefined;
    return {
      at: finished.at,
      number: finished.peer.number,
      ...(finished.peer.name ? { name: finished.peer.name } : {}),
      answered,
      ...(finished.declined && !answered ? { declined: true as const } : {}),
      ...(finished.peer.outgoing ? { outgoing: true as const } : {}),
      seconds: answered ? Math.max(0, Math.round((now - finished.answeredAt!) / 1000)) : 0,
    };
  }
}

/** rang and nobody picked it up: not answered and not turned down */
export function isMissed(record: CallRecord): boolean {
  return !record.answered && record.declined !== true && record.outgoing !== true;
}

/** newest first, at most CALL_LOG_LIMIT */
export function addRecord(log: readonly CallRecord[], record: CallRecord): CallRecord[] {
  return [record, ...log].slice(0, CALL_LOG_LIMIT);
}

/** reads a stored log; anything that is not a call record is dropped */
export function parseCallLog(raw: string | null | undefined): CallRecord[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item): item is CallRecord =>
          typeof item === 'object' &&
          item !== null &&
          typeof item.at === 'number' &&
          typeof item.number === 'string' &&
          typeof item.answered === 'boolean' &&
          typeof item.seconds === 'number' &&
          (item.name === undefined || typeof item.name === 'string') &&
          (item.declined === undefined || item.declined === true) &&
          (item.outgoing === undefined || item.outgoing === true),
      )
      .slice(0, CALL_LOG_LIMIT)
      .map((item) => {
        if (item.name !== PHONE_LEG_NAME) return item;
        // logs from before the marker was kept out of the name
        const { name: _marker, ...record } = item;
        return record;
      });
  } catch {
    return [];
  }
}

function sameDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return (
    x.getFullYear() === y.getFullYear() &&
    x.getMonth() === y.getMonth() &&
    x.getDate() === y.getDate()
  );
}

export function todayStats(log: readonly CallRecord[], now: number) {
  const today = log.filter((record) => sameDay(record.at, now));
  // an own dial is not a call that was answered, and its line time includes the customer ringing
  const answered = today.filter((record) => record.answered && !record.outgoing);
  const talk = answered.reduce((sum, record) => sum + record.seconds, 0);
  return {
    answered: answered.length,
    missed: today.filter(isMissed).length,
    averageSeconds: answered.length ? Math.round(talk / answered.length) : 0,
  };
}

/** m:ss, or h:mm:ss for an hour or more */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

/** missed calls since the Agent last opened the phone tab */
export function unseenMissed(log: readonly CallRecord[], seenAt: number): number {
  return log.filter((record) => isMissed(record) && record.at > seenAt).length;
}

export function isToday(at: number, now: number): boolean {
  return sameDay(at, now);
}

export function isYesterday(at: number, now: number): boolean {
  return sameDay(at, now - 86_400_000);
}
