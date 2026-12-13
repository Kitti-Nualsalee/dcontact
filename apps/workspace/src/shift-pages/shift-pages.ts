import type { ComponentType } from 'react';

/**
 * #1184 U4 (ADR-041): pages the Agent reads during the shift open inside the Workspace (`#/work/<id>`) instead of
 * the management tab. The id is the navigation app id, so the API still decides who sees the menu item, and the
 * page's own API checks every request. Each page loads its code when it is first opened.
 */
export interface ShiftViewer {
  /** remounts a page when the signed-in identity changes */
  identityKey: string;
  /** `dc_user_id`, to label "You" */
  userId: string;
  /** realm roles of the access token; they only pick a page, the API checks every request */
  roles: readonly string[];
}

export interface ShiftPageProps {
  apiBaseUrl: string;
  accessToken: () => string | undefined;
  viewer: ShiftViewer;
  /** one thing on the page from the route (`#/work/<page>/<item>`) */
  item?: string;
  /** #1185 U5: whether the page is on screen — a page left stays mounted but hidden */
  active: boolean;
  /** whether another shift page is in this Workspace's menu, so a link can open it in place */
  hasPage: (id: ShiftPageId) => boolean;
}

type Loader = () => Promise<{ default: ComponentType<ShiftPageProps> }>;

export const SHIFT_PAGES = {
  'agent-history': () => import('./agent-history-page.js'),
  'team-cases': () => import('./team-cases-page.js'),
  'my-quality': () => import('./my-quality-page.js'),
  'team-recordings': () => import('./team-recordings-page.js'),
  'team-history': () => import('./team-history-page.js'),
  'team-evaluations': () => import('./team-evaluations-page.js'),
  'wfm-time-off': () => import('./wfm-time-off-page.js'),
  'wfm-adherence': () => import('./wfm-adherence-page.js'),
  'outbound-preview': () => import('./outbound-preview-page.js'),
} as const satisfies Record<string, Loader>;

export type ShiftPageId = keyof typeof SHIFT_PAGES;

/**
 * #1185 U5: the Supervisor's pages open under the team button (`?view=supervisor#/team/<id>`), over the live team
 * view, which stays mounted and keeps updating; every other page is the Agent's (`#/work/<id>`)
 */
const TEAM_PAGES: ReadonlySet<ShiftPageId> = new Set<ShiftPageId>([
  'team-recordings',
  'team-history',
  'team-evaluations',
  'wfm-time-off',
  'wfm-adherence',
  'outbound-preview',
]);

export type ShiftArea = 'work' | 'team';

export function shiftAreaOf(id: ShiftPageId): ShiftArea {
  return TEAM_PAGES.has(id) ? 'team' : 'work';
}

export function isShiftPage(id: string | undefined): id is ShiftPageId {
  return id !== undefined && Object.prototype.hasOwnProperty.call(SHIFT_PAGES, id);
}

/**
 * a page this viewer reads in the Workspace; otherwise its menu item still opens the management tab.
 * #1075: an Admin or Supervisor only reads one case from a link there (realm roles are composite, so they also hold `agent`)
 */
export function opensInShell(id: string, roles: readonly string[]): id is ShiftPageId {
  if (!isShiftPage(id)) return false;
  if (id === 'team-cases') return !roles.includes('admin') && !roles.includes('supervisor');
  return true;
}
