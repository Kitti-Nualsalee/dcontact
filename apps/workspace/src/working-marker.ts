import type { StatusChoice } from './agent-status.js';

/**
 * #1158 U3 (owner decision 4): a reload while taking work must not ask for the status again. Closing the page
 * releases the lease (the server puts the Agent OFFLINE), so this tab remembers that it was working and with
 * which status, and starts again by itself.
 *
 * Only a reload counts: the page stamps `unloadedAt` when it goes away and the next load resumes only within
 * `RESUME_WINDOW_MS` of that, for the same agent. A duplicated tab copies sessionStorage from a page that is
 * still alive (no stamp), and a tab the browser restores the next day is long past the window: both show the
 * start page, so neither takes work by itself.
 */
const WORKING_KEY = 'dcontact.workspace.working';
export const RESUME_WINDOW_MS = 30_000;

export interface WorkingMarker {
  choice: Exclude<StatusChoice, { state: 'OFFLINE' }>;
  /** the agent who was working: another sign-in in the same tab starts at the start page */
  agentId: string;
  /** the lease this tab held: if its release has not reached the server yet, the tab takes it over itself */
  leaseId?: string;
  /** when the page went away (pagehide) */
  unloadedAt?: number;
}

type Store = () => Storage;
const session: Store = () => sessionStorage;

export function readWorkingMarker(storage: Store = session): WorkingMarker | undefined {
  try {
    const value: unknown = JSON.parse(storage().getItem(WORKING_KEY) ?? 'null');
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    if (typeof record.agentId !== 'string') return undefined;
    const choice = record.choice as Record<string, unknown> | null | undefined;
    if (!choice || typeof choice !== 'object') return undefined;
    const extra = {
      agentId: record.agentId,
      ...(typeof record.leaseId === 'string' ? { leaseId: record.leaseId } : {}),
      ...(typeof record.unloadedAt === 'number' ? { unloadedAt: record.unloadedAt } : {}),
    };
    if (choice.state === 'AVAILABLE') return { choice: { state: 'AVAILABLE' }, ...extra };
    if (choice.state === 'BREAK' && typeof choice.reasonCode === 'string')
      return { choice: { state: 'BREAK', reasonCode: choice.reasonCode }, ...extra };
    // #1329 Not Ready without a reason
    if (choice.state === 'BREAK' && choice.reasonCode === undefined)
      return { choice: { state: 'BREAK' }, ...extra };
  } catch {
    // unreadable = not working
  }
  return undefined;
}

/** Offline, the end of work or sign-out clears it: the next load shows the start page */
export function writeWorkingMarker(
  marker: { choice: StatusChoice; agentId: string; leaseId?: string | undefined } | undefined,
  storage: Store = session,
): void {
  try {
    if (!marker || marker.choice.state === 'OFFLINE') {
      storage().removeItem(WORKING_KEY);
      return;
    }
    const { choice, agentId, leaseId } = marker;
    storage().setItem(WORKING_KEY, JSON.stringify({ choice, agentId, leaseId }));
  } catch {
    // without storage a reload shows the start page, as before
  }
}

/** pagehide: this page goes away now (reload, navigation or close) */
export function stampUnload(now: number, storage: Store = session): void {
  stampOwnLease(now, storage);
  const marker = readWorkingMarker(storage);
  if (!marker) return;
  try {
    storage().setItem(WORKING_KEY, JSON.stringify({ ...marker, unloadedAt: now }));
  } catch {
    // the next load shows the start page
  }
}

/** the marker to resume from on this load, if this load is a reload of the same agent's working page */
export function resumableMarker(
  marker: WorkingMarker | undefined,
  agentId: string,
  now: number,
): WorkingMarker | undefined {
  if (!marker || marker.agentId !== agentId || marker.unloadedAt === undefined) return undefined;
  const since = now - marker.unloadedAt;
  return since >= 0 && since <= RESUME_WINDOW_MS ? marker : undefined;
}

/**
 * #1158 U3: the lease this tab holds, kept apart from the working status — a reload on the start page has a
 * lease too (taken when the page opened), and the next load would otherwise find "work is taken elsewhere"
 * pointing at itself. Stamped on pagehide like the marker, so a duplicated tab never reclaims it.
 */
const OWN_LEASE_KEY = 'dcontact.workspace.ownLease';

export function rememberOwnLease(leaseId: string | undefined, storage: Store = session): void {
  try {
    if (leaseId) storage().setItem(OWN_LEASE_KEY, JSON.stringify({ leaseId }));
    else storage().removeItem(OWN_LEASE_KEY);
  } catch {
    // the next load asks before moving the work, as before
  }
}

function stampOwnLease(now: number, storage: Store): void {
  try {
    const value: unknown = JSON.parse(storage().getItem(OWN_LEASE_KEY) ?? 'null');
    if (
      !value ||
      typeof value !== 'object' ||
      typeof (value as { leaseId?: unknown }).leaseId !== 'string'
    )
      return;
    storage().setItem(OWN_LEASE_KEY, JSON.stringify({ ...value, unloadedAt: now }));
  } catch {
    // nothing to stamp
  }
}

/** the lease id a reload of this tab may take back without asking, if the holder is that lease */
export function reclaimableLease(now: number, storage: Store = session): string | undefined {
  try {
    const value = JSON.parse(storage().getItem(OWN_LEASE_KEY) ?? 'null') as {
      leaseId?: unknown;
      unloadedAt?: unknown;
    } | null;
    if (!value || typeof value.leaseId !== 'string' || typeof value.unloadedAt !== 'number')
      return undefined;
    const since = now - value.unloadedAt;
    return since >= 0 && since <= RESUME_WINDOW_MS ? value.leaseId : undefined;
  } catch {
    return undefined;
  }
}
