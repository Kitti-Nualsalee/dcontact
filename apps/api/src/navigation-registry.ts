import { internalChatEnabled } from './internal-chat-access.js';
/**
 * D1.12 (#451): the app registry of Console/Workspace and the visibility/pin rules (D1.2 #422)
 *
 * - the visible app list is computed on the server only: role (from the token) + effective entitlement (ADR-009)
 *   apps that fail are removed before reaching the browser — there is no "locked" state in the launcher/rail
 * - entitlement: an app that names a key needs `entitlements[key] === true` from the plan binding (fail-closed)
 *   except a tenant with **no plan binding at all** (a pre-A1 tenant such as demo), which uses the role alone because
 *   such tenants have no concept of a plan yet — a tenant from provisioning always has a binding so it stays fail-closed
 *   (decided by the user 2026-09-25 in #451)
 * - module keys are snake_case following the plan checker (`planEntitlementErrors`) — ADR-025 calls
 *   `modules.journey.*` and ADR-027 calls `modules.contactGovernance.*`
 * - the registry has only screens that really exist — a new app adds a row here together with the launcher i18n key
 */

import { resolveQmHumanEvaluation } from './qm-evaluation-config.js';
import { resolveRecordingSupervisorPlayback } from './recording-playback-config.js';
import { resolveLineChat } from './line-chat-config.js';
import { resolveWebchat } from './webchat-config.js';
import {
  resolveWfmForecast,
  resolveWfmIntraday,
  resolveWfmRta,
  resolveWfmScheduling,
} from './wfm-config.js';
import { resolveFlows } from '@d-contact/shared';
import { resolveDispositions } from './dispositions-config.js';
import { resolveConfigHistory } from './config-history-config.js';
import { resolveInboundBlocks } from './inbound-blocks-config.js';
import { resolveCrmUrl } from './crm-url-config.js';
import { resolveRolesPage } from './roles-page-config.js';
import { resolveOutboundPreview } from './outbound-preview-config.js';

export const MAX_PINS = 15;

export const NAVIGATION_GROUPS = [
  'live',
  'automation',
  'operations',
  'quality',
  'data',
  'settings',
] as const;
export type NavigationGroupId = (typeof NAVIGATION_GROUPS)[number];

/**
 * #651: work areas on the rail (order = order on the rail, per `mockups/assets/app.js` RAIL)
 * an area with no item the user can see is not sent to the browser — adding a page = adding a row to `NAVIGATION_APPS` that names area/section
 * together with the `navigation.areas.<id>` / `navigation.sections.<id>` text of the Console and Workspace
 */
export const NAVIGATION_AREAS = [
  'home',
  'workspace',
  'internal-chat',
  'phone',
  'supervisor',
  'outbound',
  'journeys',
  'governance',
  'cases',
  'routing',
  'ai',
  'customers',
  'people',
  'wfm',
  'qm',
  'analytics',
  'integrations',
  'history',
  'reports',
  'settings',
] as const;
export type NavigationAreaId = (typeof NAVIGATION_AREAS)[number];

export type NavigationHostApp = 'console' | 'workspace';

/**
 * #658: sub-pages of an app (e.g. the Governance tabs) — shown as items in the submenu instead of tabs in the page
 * not a separate app: pinning/launcher stay at the app level and the visibility permission equals the app's (the target API authorizes every request itself)
 */
export interface NavigationPageDefinition {
  /** id within the app (a-z, hyphen) */
  id: string;
  /** key in the shell catalog */
  labelKey: string;
  /** path inside the app's host app — must contain no PII */
  path: string;
}

export interface NavigationAppDefinition {
  id: string;
  group: NavigationGroupId;
  /** key in the shell catalog (D1.13) */
  labelKey: string;
  /** #651: the work area on the rail that this item belongs to */
  area: NavigationAreaId;
  /** #651: sub-group in the area's submenu — the id is the key of `navigation.sections.<id>` (a-z, hyphen) */
  section: string;
  hostApp: NavigationHostApp;
  /** path inside the host app — must contain no PII; a link across host apps opens a new tab (ADR-026 item 3) */
  path: string;
  /** at least one realm role — visibility only; the target API still authorizes every request itself */
  roles: readonly string[];
  entitlement?: string;
  /** #658: sub-pages in the submenu (in order); omitted = the app's single item */
  pages?: readonly NavigationPageDefinition[];
}

/**
 * #967 team recordings for Supervisors — in the menu only for deployments that set
 * `RECORDING_SUPERVISOR_PLAYBACK=on`; the API checks permission by the answering team on every request
 */
export const TEAM_RECORDINGS_APP: NavigationAppDefinition = Object.freeze({
  id: 'team-recordings',
  area: 'supervisor',
  section: 'work',
  group: 'operations',
  labelKey: 'navigation.apps.teamRecordings',
  hostApp: 'console',
  path: '/?view=team-recordings',
  roles: ['supervisor'],
});

/**
 * #1095 customer channels — one menu item for Web Chat and LINE, in the menu when `WEBCHAT=on` or `LINE_CHAT=on`
 * the Admin edits and the Supervisor reads; the API reads the role from the DB on every request
 */
export const CUSTOMER_CHANNELS_APP: NavigationAppDefinition = Object.freeze({
  id: 'customer-channels',
  area: 'integrations',
  section: 'channels',
  group: 'settings',
  labelKey: 'navigation.apps.customerChannels',
  hostApp: 'console',
  path: '/?view=customer-channels',
  roles: ['supervisor', 'admin'],
});

/**
 * #971 human quality evaluation — in the menu only for deployments that set `QM_HUMAN_EVALUATION=on`
 * the API checks the role from the DB and the answering team on every request
 */
export const QM_HUMAN_EVALUATION_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'team-evaluations',
    area: 'qm',
    section: 'work',
    group: 'quality',
    labelKey: 'navigation.apps.teamEvaluations',
    hostApp: 'console',
    path: '/?view=team-evaluations',
    roles: ['supervisor'],
  },
  {
    id: 'my-quality',
    area: 'qm',
    section: 'work',
    group: 'quality',
    labelKey: 'navigation.apps.myQuality',
    hostApp: 'console',
    path: '/?view=my-quality',
    roles: ['agent'],
  },
  {
    id: 'qm-forms',
    area: 'qm',
    section: 'configuration',
    group: 'quality',
    labelKey: 'navigation.apps.qmForms',
    hostApp: 'console',
    path: '/?view=qm-forms',
    roles: ['admin'],
  },
]);

/**
 * #1073 WFM scheduling — in the menu only for deployments that set `WFM_SCHEDULING=on`
 * schedules are for admins and planners (realm role `wfm_planner`), the setup for admins
 * (docs/plans/workforce-management-full.md §3); agents see their shifts in the Workspace
 */
export const WFM_SCHEDULING_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'wfm-schedules',
    area: 'wfm',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.wfmSchedules',
    hostApp: 'console',
    path: '/?view=wfm-schedules',
    roles: ['admin', 'wfm_planner'],
  },
  // #1080 time off: the team's Supervisor or an Admin decides (the API checks the team on every request)
  {
    id: 'wfm-time-off',
    area: 'wfm',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.wfmTimeOff',
    hostApp: 'console',
    path: '/?view=wfm-time-off',
    roles: ['supervisor', 'admin'],
  },
  // #1080 daily adherence of the team (Supervisor) or everyone (Admin)
  {
    id: 'wfm-adherence',
    area: 'wfm',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.wfmAdherence',
    hostApp: 'console',
    path: '/?view=wfm-adherence',
    roles: ['supervisor', 'admin'],
  },
  {
    id: 'wfm-setup',
    area: 'wfm',
    section: 'configuration',
    group: 'settings',
    labelKey: 'navigation.apps.wfmSetup',
    hostApp: 'console',
    path: '/?view=wfm-setup',
    roles: ['admin'],
  },
]);

/**
 * #1202 WFM W3 live board — in the menu only for deployments that set `WFM_RTA=on` (with scheduling on);
 * the team's Supervisor, an Admin or a planner (realm role `wfm_planner`, plan §3)
 */
export const WFM_RTA_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'wfm-rta',
    area: 'wfm',
    section: 'work',
    group: 'live',
    labelKey: 'navigation.apps.wfmRta',
    hostApp: 'console',
    path: '/?view=wfm-rta',
    roles: ['supervisor', 'admin', 'wfm_planner'],
  },
]);

/**
 * #1222 WFM W4 forecasts — in the menu only for deployments that set `WFM_FORECAST=on` (with scheduling and the live
 * board on); for an Admin or a planner (realm role `wfm_planner`), like the API
 */
export const WFM_FORECAST_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'wfm-forecasts',
    area: 'wfm',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.wfmForecasts',
    hostApp: 'console',
    path: '/?view=wfm-forecasts',
    roles: ['admin', 'wfm_planner'],
  },
]);

/**
 * #1278 WFM W5 intraday — in the menu only for deployments that set `WFM_INTRADAY=on` (with every WFM switch before it
 * on); the Supervisor of someone in a planning group, an Admin or a planner
 */
export const WFM_INTRADAY_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'wfm-intraday',
    area: 'wfm',
    section: 'work',
    group: 'live',
    labelKey: 'navigation.apps.wfmIntraday',
    hostApp: 'console',
    path: '/?view=wfm-intraday',
    roles: ['supervisor', 'admin', 'wfm_planner'],
  },
]);

/**
 * #1086 preview campaigns — in the menu only for deployments that set `OUTBOUND_PREVIEW=on`;
 * a Supervisor manages their team's campaigns, an Admin every team's (the API checks the team on every request)
 */
export const OUTBOUND_PREVIEW_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'outbound-preview',
    area: 'outbound',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.outboundPreview',
    hostApp: 'console',
    path: '/?view=outbound-preview',
    roles: ['supervisor', 'admin'],
  },
]);

/**
 * #1214: business hours and closures. Flows are the only reader for now, so the page follows the same
 * switch as flows (`FLOWS`). An Admin edits; a Supervisor reads (the API checks the role on every request).
 */
export const BUSINESS_HOURS_APP: NavigationAppDefinition = Object.freeze({
  id: 'business-hours',
  area: 'routing',
  section: 'configuration',
  group: 'settings',
  labelKey: 'navigation.apps.businessHours',
  hostApp: 'console',
  path: '/?view=business-hours',
  roles: ['admin', 'supervisor'],
});

const BASE_NAVIGATION_APPS: readonly NavigationAppDefinition[] = Object.freeze([
  {
    id: 'home',
    area: 'home',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.home',
    hostApp: 'console',
    path: '/?view=home',
    roles: ['agent', 'supervisor', 'admin', 'compliance'],
  },
  {
    id: 'agent-workspace',
    area: 'workspace',
    section: 'work',
    group: 'live',
    labelKey: 'navigation.apps.agentWorkspace',
    hostApp: 'workspace',
    path: '/',
    roles: ['agent', 'supervisor', 'admin'],
  },
  {
    id: 'internal-chat',
    area: 'internal-chat',
    section: 'work',
    group: 'live',
    labelKey: 'navigation.apps.internalChat',
    hostApp: 'workspace',
    path: '/#chat',
    roles: ['agent', 'supervisor', 'admin', 'compliance'],
  },
  {
    // #1112 (ADR-040): an employee calls a number outside customer work; the role is separate from `agent`
    id: 'phone',
    area: 'phone',
    section: 'work',
    group: 'live',
    labelKey: 'navigation.apps.phone',
    hostApp: 'workspace',
    path: '/#phone',
    roles: ['phone.use'],
    entitlement: 'module_phone',
  },
  {
    id: 'supervisor-workspace',
    area: 'supervisor',
    section: 'live',
    group: 'live',
    labelKey: 'navigation.apps.supervisorWorkspace',
    hostApp: 'workspace',
    path: '/?view=supervisor',
    roles: ['supervisor', 'admin'],
  },
  {
    id: 'journeys',
    area: 'journeys',
    section: 'work',
    group: 'automation',
    labelKey: 'navigation.apps.journeys',
    hostApp: 'console',
    path: '/?view=journeys',
    roles: ['supervisor', 'admin'],
    entitlement: 'module_journey',
  },
  {
    id: 'contact-governance',
    area: 'governance',
    section: 'work',
    group: 'quality',
    labelKey: 'navigation.apps.contactGovernance',
    hostApp: 'console',
    path: '/?view=governance',
    roles: ['supervisor', 'admin', 'compliance'],
    entitlement: 'module_contact_governance',
    // #658: Governance page tabs → items in the submenu (the path matches `parseGovernanceLocation`)
    pages: [
      {
        id: 'overview',
        labelKey: 'navigation.pages.contactGovernance.overview',
        path: '/?view=governance&section=overview',
      },
      {
        id: 'exceptions',
        labelKey: 'navigation.pages.contactGovernance.exceptions',
        path: '/?view=governance&section=exceptions',
      },
      {
        id: 'policies',
        labelKey: 'navigation.pages.contactGovernance.policies',
        path: '/?view=governance&section=policies',
      },
      {
        id: 'audit',
        labelKey: 'navigation.pages.contactGovernance.audit',
        path: '/?view=governance&section=audit',
      },
    ],
  },
  {
    // E1.11 (#485): allowlist of origins that embed dphone — ADMIN edits, SUPERVISOR views
    // the launcher hides it when there is no `modules.api.cti`; opening the URL directly shows a locked page with a message about the plan
    id: 'dphone-embedding',
    area: 'integrations',
    section: 'embedding',
    group: 'settings',
    labelKey: 'navigation.apps.dphoneEmbedding',
    hostApp: 'console',
    path: '/?view=dphone-embedding',
    roles: ['supervisor', 'admin'],
    entitlement: 'module_api_cti',
  },
  {
    id: 'agent-history',
    area: 'history',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.agentHistory',
    hostApp: 'console',
    path: '/?view=agent-history',
    roles: ['agent'],
  },
  {
    // #986 team history and work summary — a Supervisor sees their own team, an Admin sees all teams (the API checks the DB on every request)
    id: 'team-history',
    area: 'history',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.teamHistory',
    hostApp: 'console',
    path: '/?view=team-history',
    roles: ['supervisor', 'admin'],
  },
  {
    // #956 cases the Agent handles in the team — the API checks permission per request itself (sees only their own team's cases)
    id: 'team-cases',
    area: 'cases',
    section: 'work',
    group: 'operations',
    labelKey: 'navigation.apps.teamCases',
    hostApp: 'console',
    path: '/?view=team-cases',
    roles: ['agent'],
  },
  {
    id: 'voice-routing',
    area: 'routing',
    section: 'configuration',
    group: 'settings',
    labelKey: 'navigation.apps.voiceRouting',
    hostApp: 'console',
    path: '/?view=voice-routing',
    roles: ['admin', 'supervisor'],
    pages: [
      {
        id: 'queues',
        labelKey: 'navigation.pages.voiceRouting.queues',
        path: '/?view=voice-routing&section=queues',
      },
      {
        id: 'skills',
        labelKey: 'navigation.pages.voiceRouting.skills',
        path: '/?view=voice-routing&section=skills',
      },
      {
        id: 'destinations',
        labelKey: 'navigation.pages.voiceRouting.destinations',
        path: '/?view=voice-routing&section=destinations',
      },
      {
        id: 'agent-skills',
        labelKey: 'navigation.pages.voiceRouting.agentSkills',
        path: '/?view=voice-routing&section=agent-skills',
      },
    ],
  },
  {
    id: 'tenant-people',
    area: 'people',
    section: 'accounts',
    group: 'settings',
    labelKey: 'navigation.apps.tenantPeople',
    hostApp: 'console',
    path: '/?view=tenant-people',
    roles: ['admin'],
    pages: [
      {
        id: 'users',
        labelKey: 'navigation.pages.tenantPeople.users',
        path: '/?view=tenant-people',
      },
      {
        id: 'agent-skills',
        labelKey: 'navigation.pages.tenantPeople.agentSkills',
        path: '/?view=tenant-people&section=agent-skills',
      },
    ],
  },
  {
    // Cus360 C2 (#792): Customers + read-only profile; no Agent/Compliance (no generic directory, R1 C)
    // per-item permission is decided at the API on every request — the role here is only menu visibility
    id: 'customers',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customers',
    hostApp: 'console',
    path: '/?view=customers',
    roles: ['admin', 'supervisor'],
  },
  {
    id: 'customer-overview',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customerOverview',
    hostApp: 'console',
    path: '/?view=customer-overview',
    roles: ['admin'],
  },
  {
    id: 'customer-rules',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customerRules',
    hostApp: 'console',
    path: '/?view=customer-rules',
    roles: ['admin'],
  },
  {
    id: 'customer-activity',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customerActivity',
    hostApp: 'console',
    path: '/?view=customer-activity',
    roles: ['admin'],
  },
  {
    id: 'customer-tags',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customerTags',
    hostApp: 'console',
    path: '/?view=customer-tags',
    roles: ['admin'],
  },
  {
    id: 'customer-import',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customerImport',
    hostApp: 'console',
    path: '/?view=customer-import',
    roles: ['admin'],
  },
  {
    id: 'customer-access',
    area: 'customers',
    section: 'customers',
    group: 'operations',
    labelKey: 'navigation.apps.customerAccess',
    hostApp: 'console',
    path: '/?view=customer-access',
    roles: ['admin'],
  },
  {
    id: 'core-settings',
    area: 'settings',
    section: 'configuration',
    group: 'settings',
    labelKey: 'navigation.apps.coreSettings',
    hostApp: 'console',
    path: '/?view=core-settings&page=organization',
    roles: ['admin', 'supervisor'],
    pages: [
      {
        id: 'organization',
        labelKey: 'navigation.pages.coreSettings.organization',
        path: '/?view=core-settings&page=organization',
      },
      {
        id: 'teams',
        labelKey: 'navigation.pages.coreSettings.teams',
        path: '/?view=core-settings&page=teams',
      },
      {
        id: 'not-ready-reasons',
        labelKey: 'navigation.pages.coreSettings.notReadyReasons',
        path: '/?view=core-settings&page=not-ready-reasons',
      },
    ],
  },
]);

/** #AM3 the tenant's dispositions and sets, right after routing settings */
const DISPOSITIONS_APP: NavigationAppDefinition = Object.freeze({
  id: 'dispositions',
  area: 'routing',
  section: 'configuration',
  group: 'settings',
  labelKey: 'navigation.apps.dispositions',
  hostApp: 'console',
  path: '/?view=dispositions',
  roles: ['admin', 'supervisor'],
});

/** #AM3 adds the dispositions page after routing settings when the deployment has it on */
export function withDispositionsApp(
  apps: readonly NavigationAppDefinition[],
  enabled: boolean,
): readonly NavigationAppDefinition[] {
  if (!enabled) return apps;
  const list = [...apps];
  const routing = list.findIndex((app) => app.id === 'voice-routing');
  // without routing settings the page goes last rather than silently first
  list.splice(routing === -1 ? list.length : routing + 1, 0, DISPOSITIONS_APP);
  return Object.freeze(list);
}

/**
 * #1201 Flow Designer (ADR-042) — in the menu only for deployments that set `FLOWS=on`; Admin edits,
 * Supervisor reads, and the Flow API checks the role on every request
 */
export const FLOWS_APP: NavigationAppDefinition = Object.freeze({
  id: 'flows',
  area: 'journeys',
  section: 'work',
  group: 'automation',
  labelKey: 'navigation.apps.flows',
  hostApp: 'console',
  path: '/?view=flows',
  roles: ['admin', 'supervisor'],
  pages: [
    { id: 'flows', labelKey: 'navigation.pages.flows.flows', path: '/?view=flows' },
    {
      id: 'entries',
      labelKey: 'navigation.pages.flows.entries',
      path: '/?view=flows&section=entries',
    },
    {
      id: 'prompts',
      labelKey: 'navigation.pages.flows.prompts',
      path: '/?view=flows&section=prompts',
    },
    // #1372 6f tables a LOOKUP step reads
    {
      id: 'data-tables',
      labelKey: 'navigation.pages.flows.dataTables',
      path: '/?view=flows&section=data-tables',
    },
    // #1331 bots and endpoints flows reach outside through
    {
      id: 'automation',
      labelKey: 'navigation.pages.flows.automation',
      path: '/?view=flows&section=automation',
    },
  ],
});

/**
 * the deployment's app list: adds team recordings after "live team" and the quality evaluation app
 * at the end of the list when enabled (area `qm` is already in the order of `NAVIGATION_AREAS`)
 */
export function navigationApps(
  recordingPlayback: boolean,
  qmHumanEvaluation = false,
  webchat = false,
  lineChat = false,
  wfmScheduling = false,
  outboundPreview = false,
  wfmRta = false,
  wfmForecast = false,
  flows = false,
  wfmIntraday = false,
): readonly NavigationAppDefinition[] {
  const apps = [...BASE_NAVIGATION_APPS];
  if (flows) {
    const after = apps.findIndex((app) => app.id === 'journeys') + 1;
    apps.splice(after, 0, FLOWS_APP);
  }
  if (recordingPlayback) {
    const after = apps.findIndex((app) => app.id === 'supervisor-workspace') + 1;
    apps.splice(after, 0, TEAM_RECORDINGS_APP);
  }
  if (qmHumanEvaluation) apps.push(...QM_HUMAN_EVALUATION_APPS);
  if (webchat || lineChat) {
    const after = apps.findIndex((app) => app.id === 'dphone-embedding') + 1;
    apps.splice(after, 0, CUSTOMER_CHANNELS_APP);
  }
  if (wfmScheduling) apps.push(...WFM_SCHEDULING_APPS);
  if (wfmScheduling && wfmRta) apps.push(...WFM_RTA_APPS);
  if (wfmScheduling && wfmRta && wfmForecast && wfmIntraday) apps.push(...WFM_INTRADAY_APPS);
  if (wfmScheduling && wfmRta && wfmForecast) apps.push(...WFM_FORECAST_APPS);
  if (outboundPreview) apps.push(...OUTBOUND_PREVIEW_APPS);
  if (flows) {
    const after = apps.findIndex((app) => app.id === 'voice-routing') + 1;
    apps.splice(after, 0, BUSINESS_HOURS_APP);
  }
  return Object.freeze(apps);
}

/** #1321 (AM6) who changed which setting and when, last in the settings area */
const CONFIG_HISTORY_APP: NavigationAppDefinition = Object.freeze({
  id: 'config-history',
  area: 'settings',
  section: 'configuration',
  group: 'settings',
  labelKey: 'navigation.apps.configHistory',
  hostApp: 'console',
  path: '/?view=config-history',
  roles: ['admin', 'compliance'],
});

export function withConfigHistoryApp(
  apps: readonly NavigationAppDefinition[],
  enabled: boolean,
): readonly NavigationAppDefinition[] {
  return enabled ? Object.freeze([...apps, CONFIG_HISTORY_APP]) : apps;
}

/** #1323 what each role may do; next to the accounts, also for compliance who cannot open those */
const ROLES_APP: NavigationAppDefinition = Object.freeze({
  id: 'roles',
  area: 'people',
  section: 'accounts',
  group: 'settings',
  labelKey: 'navigation.apps.roles',
  hostApp: 'console',
  path: '/?view=roles',
  roles: ['admin', 'compliance'],
});

export function withRolesApp(
  apps: readonly NavigationAppDefinition[],
  enabled: boolean,
): readonly NavigationAppDefinition[] {
  if (!enabled) return apps;
  const list = [...apps];
  const people = list.findIndex((app) => app.id === 'tenant-people');
  list.splice(people < 0 ? list.length : people + 1, 0, ROLES_APP);
  return Object.freeze(list);
}

/** #1327 the block list of incoming calls; after the dispositions, or the routing settings when those are off */
const INBOUND_BLOCKS_APP: NavigationAppDefinition = Object.freeze({
  id: 'inbound-blocks',
  area: 'routing',
  section: 'configuration',
  group: 'settings',
  labelKey: 'navigation.apps.inboundBlocks',
  hostApp: 'console',
  path: '/?view=inbound-blocks',
  roles: ['admin', 'supervisor'],
});

export function withInboundBlocksApp(
  apps: readonly NavigationAppDefinition[],
  enabled: boolean,
): readonly NavigationAppDefinition[] {
  if (!enabled) return apps;
  const list = [...apps];
  const before = Math.max(
    ...['voice-routing', 'dispositions'].map((id) => list.findIndex((app) => app.id === id)),
  );
  list.splice(before < 0 ? list.length : before + 1, 0, INBOUND_BLOCKS_APP);
  return Object.freeze(list);
}

/** #1340 (B1) the CRM page D-Phone desktop opens for a call; Admin only, next to the embedding settings */
const CRM_URL_APP: NavigationAppDefinition = Object.freeze({
  id: 'crm-url',
  area: 'integrations',
  section: 'embedding',
  group: 'settings',
  labelKey: 'navigation.apps.crmUrl',
  hostApp: 'console',
  path: '/?view=crm-url',
  roles: ['admin'],
});

export function withCrmUrlApp(
  apps: readonly NavigationAppDefinition[],
  enabled: boolean,
): readonly NavigationAppDefinition[] {
  if (!enabled) return apps;
  const list = [...apps];
  const embedding = list.findIndex((app) => app.id === 'dphone-embedding');
  list.splice(embedding < 0 ? list.length : embedding + 1, 0, CRM_URL_APP);
  return Object.freeze(list);
}

export const NAVIGATION_APPS: readonly NavigationAppDefinition[] = withCrmUrlApp(
  withRolesApp(
    withConfigHistoryApp(
      withInboundBlocksApp(
        withDispositionsApp(
          navigationApps(
            resolveRecordingSupervisorPlayback(process.env),
            resolveQmHumanEvaluation(process.env),
            resolveWebchat(process.env),
            resolveLineChat(process.env),
            resolveWfmScheduling(process.env),
            resolveOutboundPreview(process.env),
            resolveWfmRta(process.env),
            resolveWfmForecast(process.env),
            resolveFlows(process.env),
            resolveWfmIntraday(process.env),
          ),
          resolveDispositions(process.env),
        ),
        resolveInboundBlocks(process.env),
      ),
      resolveConfigHistory(process.env),
    ),
    resolveRolesPage(process.env),
  ),
  resolveCrmUrl(process.env),
);

export interface NavigationAreaItemView {
  appId: string;
  /** #658: sent only for apps that have sub-pages — an older client sees a single item per `appId` */
  pages?: NavigationPageDefinition[];
}

export interface NavigationAreaView {
  id: NavigationAreaId;
  sections: { id: string; items: NavigationAreaItemView[] }[];
}

/**
 * #651: areas/sub-groups/menu items from apps the user can already see, only
 * area order follows `NAVIGATION_AREAS`; sub-groups and items follow the registry order; empty areas are not sent
 */
export function visibleAreas(visible: readonly NavigationAppDefinition[]): NavigationAreaView[] {
  return NAVIGATION_AREAS.flatMap((areaId) => {
    const sections: NavigationAreaView['sections'] = [];
    for (const app of visible) {
      if (app.area !== areaId) continue;
      let section = sections.find((candidate) => candidate.id === app.section);
      if (!section) {
        section = { id: app.section, items: [] };
        sections.push(section);
      }
      section.items.push({
        appId: app.id,
        ...(app.pages && app.pages.length > 0
          ? { pages: app.pages.map((page) => ({ ...page })) }
          : {}),
      });
    }
    return sections.length > 0 ? [{ id: areaId, sections }] : [];
  });
}

/**
 * #1187 U7.1 (ADR-041): area order of the management center (Console under `ui.shell.v3`, and "More" in the Workspace);
 * the shift's own areas come last — they appear only for a page the Workspace does not hold
 */
export const MANAGEMENT_AREAS: readonly NavigationAreaId[] = Object.freeze([
  'home',
  'customers',
  'routing',
  'journeys',
  'people',
  'wfm',
  'qm',
  'ai',
  'integrations',
  'governance',
  'analytics',
  'reports',
  'settings',
  'outbound',
  'cases',
  'history',
  'supervisor',
]);

/** `null` = the tenant has no plan binding */
export type EffectiveEntitlements = Readonly<Record<string, unknown>> | null;

export function entitled(app: NavigationAppDefinition, entitlements: EffectiveEntitlements) {
  if (app.id === 'internal-chat') return internalChatEnabled(entitlements);
  if (!app.entitlement || entitlements === null) return true;
  return entitlements[app.entitlement] === true;
}

/** apps this user can see, in registry order */
export function visibleApps(
  input: { roles: readonly string[]; entitlements: EffectiveEntitlements },
  registry: readonly NavigationAppDefinition[] = NAVIGATION_APPS,
): NavigationAppDefinition[] {
  return registry.filter(
    (app) =>
      app.roles.some((role) => input.roles.includes(role)) && entitled(app, input.entitlements),
  );
}

/** apps a tenant ADMIN can put in the starter set — by the tenant's entitlement, independent of the admin's role */
export function tenantAvailableApps(
  entitlements: EffectiveEntitlements,
  registry: readonly NavigationAppDefinition[] = NAVIGATION_APPS,
): NavigationAppDefinition[] {
  return registry.filter((app) => entitled(app, entitlements));
}

export type PinSource = 'USER' | 'TENANT' | 'SYSTEM';

/**
 * effective pins: the user overrides the tenant; neither = the visible apps in registry order
 * a pin that was set but is now invisible (role/plan changed) is filtered out on read, without revealing that it still exists
 */
export function effectivePins(input: {
  visible: readonly NavigationAppDefinition[];
  userPins: readonly string[] | null;
  tenantPins: readonly string[] | null;
}): { appIds: string[]; source: PinSource } {
  const visibleIds = new Set(input.visible.map((app) => app.id));
  const keepVisible = (ids: readonly string[]) => ids.filter((id) => visibleIds.has(id));
  if (input.userPins !== null) return { appIds: keepVisible(input.userPins), source: 'USER' };
  if (input.tenantPins !== null) return { appIds: keepVisible(input.tenantPins), source: 'TENANT' };
  return { appIds: input.visible.slice(0, MAX_PINS).map((app) => app.id), source: 'SYSTEM' };
}

export type PinValidationError = 'PIN_LIMIT_EXCEEDED' | 'APP_NOT_AVAILABLE';

/**
 * validate the pin set against the allowed apps — an app that does not exist and an app that exists but is not permitted get the same error
 * so this endpoint cannot be used to probe which apps exist that the caller cannot see
 */
export function pinValidationError(
  appIds: readonly string[],
  allowed: readonly NavigationAppDefinition[],
): PinValidationError | null {
  if (appIds.length > MAX_PINS) return 'PIN_LIMIT_EXCEEDED';
  const allowedIds = new Set(allowed.map((app) => app.id));
  return appIds.every((id) => allowedIds.has(id)) ? null : 'APP_NOT_AVAILABLE';
}

/**
 * #1158 U2 (ADR-041): the Workspace rail of `ui.shell.v3` — at most five buttons, in this order
 * `more` holds every other visible app (still opened in the management tab) except `home`, which the new shell has no button for
 */
export const WORKSPACE_RAIL = ['work', 'chat', 'phone', 'team', 'more'] as const;
export type WorkspaceRailId = (typeof WORKSPACE_RAIL)[number];

/**
 * tier-2 items of each rail button, in menu order — an id here must exist in the registry;
 * visibility is still decided by `visibleApps` (role + entitlement), the rail only places what is visible
 */
export const WORKSPACE_RAIL_ITEMS: Readonly<
  Record<Exclude<WorkspaceRailId, 'more'>, readonly string[]>
> = Object.freeze({
  work: ['agent-workspace', 'agent-history', 'team-cases', 'my-quality'],
  chat: ['internal-chat'],
  phone: ['phone'],
  team: [
    'supervisor-workspace',
    'team-recordings',
    'team-history',
    'team-evaluations',
    'wfm-time-off',
    'wfm-adherence',
    'outbound-preview',
  ],
});

const RAIL_EXCLUDED = new Set(['home']);

export interface WorkspaceRailView {
  id: WorkspaceRailId;
  items: { appId: string }[];
}

/** rail buttons with at least one visible item — a button that leads nowhere is not sent */
export function workspaceRail(visible: readonly NavigationAppDefinition[]): WorkspaceRailView[] {
  const visibleIds = new Set(visible.map((app) => app.id));
  const placed = new Set(Object.values(WORKSPACE_RAIL_ITEMS).flat());
  return WORKSPACE_RAIL.flatMap((id) => {
    const appIds =
      id === 'more'
        ? visible
            .map((app) => app.id)
            .filter((appId) => !placed.has(appId) && !RAIL_EXCLUDED.has(appId))
        : WORKSPACE_RAIL_ITEMS[id].filter((appId) => visibleIds.has(appId));
    return appIds.length > 0 ? [{ id, items: appIds.map((appId) => ({ appId })) }] : [];
  });
}

/**
 * #1187 U7.1: the management center's menu — the pages under "More" plus Home, in their areas.
 * Pages of the shift are left out: they open in the Workspace, so each page has one place in the menus.
 * Empty for a user with nothing to manage (an Agent): Home alone is not a management center
 */
export function managementAreas(visible: readonly NavigationAppDefinition[]): NavigationAreaView[] {
  const more = workspaceRail(visible).find((button) => button.id === 'more')?.items ?? [];
  if (!more.some((item) => visible.find((app) => app.id === item.appId)?.hostApp === 'console'))
    return [];
  const ids = new Set(['home', ...more.map((item) => item.appId)]);
  return visibleAreas(visible.filter((app) => ids.has(app.id) && app.hostApp === 'console')).sort(
    (a, b) => MANAGEMENT_AREAS.indexOf(a.id) - MANAGEMENT_AREAS.indexOf(b.id),
  );
}
