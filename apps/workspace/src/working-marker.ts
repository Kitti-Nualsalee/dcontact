import type { StatusChoice } from './agent-status.js';

/**
 * #1158 U3 (owner decision 4): a reload while taking work must not ask for the status again. Closing the page
 * releases the lease (the server puts the Agent OFFLINE), so this tab remembers that it was working and with
 * which status, and starts again by itself. Per tab (sessionStorage): a new tab starts at the start page.
 */
const WORKING_KEY = 'dcontact.workspace.working';

export interface WorkingMarker {
  choice: Exclude<StatusChoice, { state: 'OFFLINE' }>;
  /** the lease this tab held: if its release has not reached the server yet, the tab takes it over itself */
  leaseId?: string;
}

export function readWorkingMarker(
  storage: () => Storage = () => sessionStorage,
): WorkingMarker | undefined {
  try {
    const value: unknown = JSON.parse(storage().getItem(WORKING_KEY) ?? 'null');
    if (!value || typeof value !== 'object' || !('choice' in value)) return undefined;
    const choice = (value as { choice: unknown }).choice;
    if (!choice || typeof choice !== 'object' || !('state' in choice)) return undefined;
    const state = (choice as { state: unknown }).state;
    const leaseId = (value as { leaseId?: unknown }).leaseId;
    const lease = typeof leaseId === 'string' ? { leaseId } : {};
    if (state === 'AVAILABLE') return { choice: { state }, ...lease };
    const reasonCode = (choice as { reasonCode?: unknown }).reasonCode;
    if (state === 'BREAK' && typeof reasonCode === 'string')
      return { choice: { state, reasonCode }, ...lease };
  } catch {
    // unreadable = not working
  }
  return undefined;
}

/** Offline or the end of work clears it: the next load shows the start page */
export function writeWorkingMarker(
  choice: StatusChoice | undefined,
  leaseId?: string,
  storage: () => Storage = () => sessionStorage,
): void {
  try {
    if (!choice || choice.state === 'OFFLINE') storage().removeItem(WORKING_KEY);
    else storage().setItem(WORKING_KEY, JSON.stringify({ choice, leaseId }));
  } catch {
    // without storage a reload shows the start page, as before
  }
}
