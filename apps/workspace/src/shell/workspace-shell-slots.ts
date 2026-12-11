import { createContext } from 'react';

/**
 * #1158 U2: places at the bottom of the v3 tier-2 menu that the live work renders into through a portal,
 * so the agent status and the softphone stay on every page without leaving the live work's tree
 * (null = the old screens: the live work keeps them where they were)
 */
export interface WorkspaceShellSlots {
  status: HTMLElement | null;
  softphone: HTMLElement | null;
}

export const WorkspaceShellSlot = createContext<WorkspaceShellSlots>({
  status: null,
  softphone: null,
});
