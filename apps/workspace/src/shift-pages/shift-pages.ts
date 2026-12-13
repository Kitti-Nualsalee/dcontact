import type { ComponentType } from 'react';

/**
 * #1184 U4 (ADR-041): pages the Agent reads during the shift open inside the Workspace (`#/work/<id>`) instead of
 * the management tab. The id is the navigation app id, so the API still decides who sees the menu item, and the
 * page's own API checks every request. Each page loads its code when it is first opened.
 */
export interface ShiftPageProps {
  apiBaseUrl: string;
  accessToken: () => string | undefined;
  /** remounts the page when the signed-in identity changes */
  identityKey: string;
}

type Loader = () => Promise<{ default: ComponentType<ShiftPageProps> }>;

export const SHIFT_PAGES = {
  'agent-history': () => import('./agent-history-page.js'),
} as const satisfies Record<string, Loader>;

export type ShiftPageId = keyof typeof SHIFT_PAGES;

export function isShiftPage(id: string | undefined): id is ShiftPageId {
  return id !== undefined && Object.prototype.hasOwnProperty.call(SHIFT_PAGES, id);
}
