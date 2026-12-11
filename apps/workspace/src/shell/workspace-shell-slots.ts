import { createContext } from 'react';

/** #1158 U2: a page of the agent's work that the v3 menu lists (`#/work/<id>`) */
export interface WorkspaceWorkPage {
  id: 'callbacks' | 'preview' | 'shifts';
  label: string;
  /** e.g. callbacks due now — asks for action, so it shows in the attention tone */
  count?: number;
  /** what the count means, for screen readers and the folded menu's tooltip */
  countLabel?: string;
}

/**
 * #1158 U2: what the v3 shell lends the live work:
 * - places at the bottom of the tier-2 menu that the live work renders into through a portal,
 *   so the agent status stays on every page without leaving the live work's tree
 * - the agent's own pages, which only the live work knows (it holds the feature APIs)
 * `v3: false` = the old screens: the live work keeps everything where it was
 */
export interface WorkspaceShellSlots {
  v3: boolean;
  status: HTMLElement | null;
  softphone: HTMLElement | null;
  setWorkPages: (pages: readonly WorkspaceWorkPage[]) => void;
}

export const WorkspaceShellSlot = createContext<WorkspaceShellSlots>({
  v3: false,
  status: null,
  softphone: null,
  setWorkPages: () => undefined,
});
