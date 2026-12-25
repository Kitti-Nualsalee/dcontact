import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import { gatewayAccessOf, type GatewayAccess } from './gateway-auth.js';

/**
 * #1323: what each role may do, read from the same decorators the gateway guard enforces.
 *
 * This file only says which routes belong together and whose data they reach; which roles pass is never written here.
 * A test resolves every route of the API, so a new one has to be placed here or in `OUTSIDE_THE_TABLE`.
 */
export const BASE_ROLES = ['agent', 'supervisor', 'admin', 'employee'] as const;
export const ADD_ON_ROLES = ['wfm_planner', 'compliance', 'phone.use'] as const;
export type BaseRole = (typeof BASE_ROLES)[number];
export type TableRole = BaseRole | (typeof ADD_ON_ROLES)[number];

/** what a token of the role carries: the realm roles are composites (a test compares this with the realm files) */
export const TOKEN_ROLES: Readonly<Record<TableRole, readonly string[]>> = {
  agent: ['agent'],
  supervisor: ['supervisor', 'agent'],
  admin: ['admin', 'supervisor', 'agent'],
  employee: ['employee', 'phone.use'],
  wfm_planner: ['wfm_planner'],
  compliance: ['compliance'],
  'phone.use': ['phone.use'],
};

export type CapabilityLevel = 'use' | 'view' | 'manage';
export type CapabilityScope = 'own' | 'team' | 'tenant';

interface CapabilityArea {
  id: string;
  group: string;
  /** `Controller`, `Controller:read` (GET), `Controller:write` or `Controller.method`; the most exact one wins */
  routes: Partial<Record<CapabilityLevel, readonly string[]>>;
  /** `role`: an Agent reaches their own data, a Supervisor their team, the others the whole organization */
  scope: 'role' | CapabilityScope;
  /**
   * The role of an account is checked again in the database, so an Admin whose token also carries `agent` still cannot
   * work as one. `token` marks the routes where the token alone decides.
   */
  by?: 'token';
}

const both = (controller: string) => ({
  view: [`${controller}:read`],
  manage: [`${controller}:write`],
});

export const CAPABILITY_AREAS: readonly CapabilityArea[] = [
  {
    id: 'agentWork',
    group: 'work',
    scope: 'own',
    routes: {
      use: [
        'AgentWorkspaceController',
        'WorkSessionController',
        'VoiceDeviceController',
        'WebchatAgentController',
        'AgentDispositionsController',
        'ScreenPopController',
        'CrmScreenPopController',
        'CallTransfersController',
        'ClickToCallController',
        'Customer360WorkController',
        'RecordingController.pause',
        'RecordingController.resume',
        'RecordingController.pauseCall',
        'RecordingController.resumeCall',
      ],
    },
  },
  {
    id: 'agentOutbound',
    group: 'work',
    scope: 'own',
    routes: { use: ['AgentCallbacksController', 'AgentPreviewController'] },
  },
  {
    id: 'agentCases',
    group: 'work',
    scope: 'team',
    routes: { use: ['AgentCasesController'] },
  },
  {
    id: 'phone',
    group: 'work',
    scope: 'own',
    by: 'token',
    routes: { use: ['PhoneController', 'PhoneCallDeviceController', 'PhoneDevicesController'] },
  },
  {
    id: 'live',
    group: 'team',
    scope: 'role',
    routes: both('SupervisorLiveController'),
  },
  {
    id: 'teamHistory',
    group: 'team',
    scope: 'role',
    routes: { view: ['TeamHistoryController', 'TeamCasesController'] },
  },
  {
    id: 'teamRecordings',
    group: 'team',
    scope: 'role',
    routes: { view: ['RecordingPlaybackController'] },
  },
  {
    // the older way to listen, closed while `teamRecordings` is on (`closedRoutes`)
    id: 'recordings',
    group: 'team',
    scope: 'role',
    routes: { view: ['RecordingController.playback'] },
  },
  {
    id: 'campaigns',
    group: 'team',
    scope: 'role',
    routes: both('OutboundPreviewCampaignsController'),
  },
  {
    id: 'ownQuality',
    group: 'quality',
    scope: 'own',
    routes: {
      view: ['QmEvaluationController.myEvaluations', 'QmEvaluationController.myEvaluation'],
    },
  },
  {
    id: 'evaluation',
    group: 'quality',
    scope: 'role',
    routes: {
      manage: [
        'QmEvaluationController.teamInteractions',
        'QmEvaluationController.getHumanEvaluation',
        'QmEvaluationController.getTranscript',
        'QmEvaluationController.saveHumanEvaluation',
        'QmEvaluationController.publishHumanEvaluation',
      ],
    },
  },
  {
    id: 'aiEvaluation',
    group: 'quality',
    scope: 'role',
    routes: {
      manage: [
        'QmController.requestTranscription',
        'QmController.getTranscriptionJob',
        'QmController.createConsoleContext',
        'QmController.getConsoleContext',
        'QmController.publishEvaluation',
      ],
    },
  },
  {
    id: 'qualityForms',
    group: 'quality',
    scope: 'tenant',
    routes: {
      view: ['QmEvaluationController.listForms', 'QmEvaluationController.getFormVersion'],
      manage: [
        'QmEvaluationController.getForm',
        'QmEvaluationController.createForm',
        'QmEvaluationController.updateDraft',
        'QmEvaluationController.createDraft',
        'QmEvaluationController.publishDraft',
      ],
    },
  },
  {
    id: 'ownSchedule',
    group: 'workforce',
    scope: 'own',
    routes: {
      view: [
        'WfmController.myShifts',
        'WfmController.myAdherence',
        'WfmController.myTimeOff',
        'WfmController.timeOffTypes',
      ],
      manage: ['WfmController.requestTimeOff', 'WfmController.cancelTimeOff'],
    },
  },
  {
    id: 'timeOff',
    group: 'workforce',
    scope: 'role',
    routes: {
      manage: [
        'WfmController.teamAdherence',
        'WfmController.timeOffRequests',
        'WfmController.approveTimeOff',
        'WfmController.rejectTimeOff',
      ],
    },
  },
  {
    id: 'liveAdherence',
    group: 'workforce',
    scope: 'role',
    routes: {
      view: ['WfmIntradayController'],
      manage: [
        'WfmRtaController.board',
        'WfmRtaController.timeline',
        'WfmRtaController.alerts',
        'WfmRtaController.acknowledgeAlert',
        'WfmRtaController.exceptions',
        'WfmRtaController.createException',
        'WfmRtaController.decideException',
      ],
    },
  },
  {
    id: 'scheduling',
    group: 'workforce',
    scope: 'tenant',
    routes: {
      manage: [
        'WfmForecastController',
        'WfmController.schedules',
        'WfmController.schedule',
        'WfmController.createSchedule',
        'WfmController.setAssignments',
        'WfmController.publish',
        'WfmController.publishHistory',
        'WfmController.agents',
        'WfmController.sites',
        'WfmController.shiftTemplates',
      ],
    },
  },
  {
    id: 'workforceSetup',
    group: 'workforce',
    scope: 'tenant',
    routes: {
      manage: [
        'WfmController.adherenceSettings',
        'WfmController.saveAdherenceSettings',
        'WfmController.createTimeOffType',
        'WfmController.setTimeOffTypeActive',
        'WfmController.laborRuleSets',
        'WfmController.createLaborRuleSet',
        'WfmController.updateLaborRuleSet',
        'WfmController.createSite',
        'WfmController.updateSite',
        'WfmController.activityTypes',
        'WfmController.createActivityType',
        'WfmController.updateActivityType',
        'WfmController.createShiftTemplate',
        'WfmController.updateShiftTemplate',
        'WfmRtaController.createPlanningGroup',
        'WfmRtaController.updatePlanningGroup',
        'WfmRtaController.setPlanningGroupQueues',
        'WfmRtaController.setPlanningGroupHours',
        'WfmRtaController.addPlanningGroupMember',
        'WfmRtaController.endPlanningGroupMember',
      ],
    },
  },
  {
    id: 'planningGroups',
    group: 'workforce',
    scope: 'role',
    routes: {
      view: ['WfmRtaController.planningGroups', 'WfmRtaController.planningGroupMembers'],
    },
  },
  {
    id: 'customerProfiles',
    group: 'customers',
    scope: 'role',
    routes: {
      view: ['Customer360ReadController', 'Customer360Controller'],
      manage: [
        'Customer360Controller:write',
        'Customer360Controller.tagOptions',
        'Customer360Controller.command',
        'Customer360ImportController',
      ],
    },
  },
  {
    id: 'customerData',
    group: 'customers',
    scope: 'tenant',
    routes: {
      manage: [
        'Customer360OverviewController',
        'Customer360ActivityController',
        'Customer360TagCatalogController',
        'TeamSegmentScopeController',
      ],
    },
  },
  {
    id: 'queueList',
    group: 'routing',
    scope: 'tenant',
    routes: { view: ['QueueController.list'] },
  },
  {
    id: 'queues',
    group: 'routing',
    scope: 'role',
    routes: {
      view: ['TenantVoiceCatalogController:read'],
      manage: [
        'TenantVoiceCatalogController:write',
        'TenantVoiceCatalogController.command',
        'QueueController.create',
        'QueueController.update',
        'QueueController.updateRecordingPolicy',
        'QueueController.setRequiredSkills',
        'QueueController.listRequiredSkills',
        'TenantQueuePolicyController',
        'VoiceDestinationController',
        'QueueAuditController',
        'QmController.updateQueuePolicy',
      ],
    },
  },
  {
    id: 'flows',
    group: 'routing',
    scope: 'tenant',
    routes: {
      view: [
        'FlowsController:read',
        'VoicePromptsController:read',
        'FlowAutomationController:read',
        'FlowDataTablesController:read',
      ],
      manage: [
        'FlowsController:write',
        'VoicePromptsController:write',
        'FlowAutomationController:write',
        'FlowDataTablesController:write',
      ],
    },
  },
  {
    id: 'businessHours',
    group: 'routing',
    scope: 'tenant',
    routes: both('BusinessHoursController'),
  },
  {
    id: 'dispositions',
    group: 'routing',
    scope: 'tenant',
    routes: both('DispositionsController'),
  },
  {
    id: 'inboundBlocks',
    group: 'routing',
    scope: 'tenant',
    routes: both('InboundBlocksController'),
  },
  {
    id: 'chatChannels',
    group: 'channels',
    scope: 'tenant',
    routes: {
      view: [
        'WebchatWidgetController:read',
        'WebchatWidgetsController:read',
        'LineChannelController:read',
        'LineChannelsController:read',
        'ChatSettingsController:read',
      ],
      manage: [
        'WebchatWidgetController:write',
        'WebchatWidgetsController:write',
        'LineChannelController:write',
        'LineChannelsController:write',
        'ChatSettingsController:write',
        'LinePilotInboundController',
        'LinePilotTrialController',
      ],
    },
  },
  {
    id: 'embedding',
    group: 'channels',
    scope: 'tenant',
    routes: both('EmbedOriginsController'),
  },
  {
    id: 'crmUrl',
    group: 'channels',
    scope: 'tenant',
    routes: { manage: ['CrmUrlController'] },
  },
  {
    id: 'people',
    group: 'organization',
    scope: 'tenant',
    routes: { manage: ['TenantPeopleController', 'PeopleDevicesController'] },
  },
  {
    id: 'organization',
    group: 'organization',
    scope: 'role',
    routes: {
      view: ['TenantCoreSettingsController:read'],
      manage: [
        'TenantCoreSettingsController:write',
        'TenantCoreSettingsController.command',
        'NavigationController.putTenantDefaultPins',
      ],
    },
  },
  {
    id: 'agentRules',
    group: 'organization',
    scope: 'tenant',
    routes: both('AgentPolicyController'),
  },
  {
    id: 'accountPolicy',
    group: 'organization',
    scope: 'tenant',
    routes: { manage: ['AccountPolicyController'] },
  },
  {
    id: 'recordingRetention',
    group: 'organization',
    scope: 'tenant',
    routes: {
      manage: [
        'RecordingController.runRetention',
        'RecordingController.placeLegalHold',
        'RecordingController.releaseLegalHold',
      ],
    },
  },
  {
    id: 'settingsHistory',
    group: 'organization',
    scope: 'tenant',
    routes: { view: ['ConfigHistoryController', 'RoleCapabilitiesController'] },
  },
  {
    id: 'contactPreferences',
    group: 'governance',
    scope: 'tenant',
    by: 'token',
    routes: {
      view: ['ContactGovernanceContactQueryController'],
      manage: [
        'ContactGovernancePreferencesController.create',
        'ContactGovernanceCallbackRequestsController',
      ],
    },
  },
  {
    id: 'contactDecisions',
    group: 'governance',
    scope: 'tenant',
    by: 'token',
    routes: { view: ['ContactGovernanceDecisionQueryController'] },
  },
  {
    id: 'contactMetrics',
    group: 'governance',
    scope: 'role',
    by: 'token',
    routes: {
      view: ['ContactGovernanceCg5QueryController:read'],
      manage: ['ContactGovernanceCg5QueryController.acknowledge'],
    },
  },
  {
    id: 'journeyRecovery',
    group: 'organization',
    scope: 'tenant',
    by: 'token',
    routes: {
      manage: ['JourneyOwnerRecoveryController', 'JourneySegmentRecoveryController'],
    },
  },
];

/** routes that answer no question about roles, with the reason */
export const OUTSIDE_THE_TABLE: Readonly<Record<string, string>> = {
  AccountController: 'their own account',
  MeCapabilitiesController: 'everyone, their own capabilities',
  WorkspaceSessionController: 'everyone, their own session',
  InternalChatController: 'everyone in the organization',
  TenantLocaleDefaultsController: 'everyone, the default language',
  NavigationController: 'everyone, their own menu',
  // one route for an Agent (own), a Supervisor (team) and an Admin; the queue decides about the Agent
  'QmController.getTranscript': 'depends on a queue setting',
  'QmController.getEvaluation': 'depends on a queue setting',
  'ContactGovernancePreferencesController.revoke': 'who may revoke depends on who recorded it',
  JourneyAuthoringController: 'rights are granted per person, not by role',
  JourneyTemplateController: 'rights are granted per person, not by role',
  UatRunController: 'rights are granted per person, not by role',
  UatEvidenceController: 'rights are granted per person, not by role',
  // CG4: the role only opens the door, a grant of the person decides (`cg4-authorization-port.ts`)
  ContactGovernanceCg4ContactQueryController: 'rights are granted per person, not by role',
  ContactGovernanceCg4ScopeQueryController: 'rights are granted per person, not by role',
  ContactGovernanceCg4KillSwitchController: 'rights are granted per person, not by role',
  ContactGovernanceCg4AcknowledgementController: 'rights are granted per person, not by role',
  ContactGovernanceCg4ExceptionController: 'rights are granted per person, not by role',
  ContactGovernanceCg4PolicyController: 'rights are granted per person, not by role',
  ContactGovernanceCg4PolicyVersionController: 'rights are granted per person, not by role',
  ContactGovernanceCg4ObservabilityController: 'rights are granted per person, not by role',
  ContactGovernanceCg5ExportController: 'rights are granted per person, not by role',
  ContactGovernancePoliciesController: 'rights are granted per person, not by role',
  Customer360OperatorController: 'the operator of the system',
  CoreCommandProbeController: 'only in tests',
};

export interface ApiRoute {
  controller: string;
  method: string;
  write: boolean;
  access: GatewayAccess;
}

type ControllerClass = abstract new (...args: never[]) => object;

/** the routes of a controller class, as Nest mounts them */
export function controllerRoutes(controller: ControllerClass): ApiRoute[] {
  const prototype = controller.prototype as Record<string, unknown>;
  const methods = new Set<string>();
  for (let from: object = prototype; from !== Object.prototype; from = Object.getPrototypeOf(from))
    for (const name of Object.getOwnPropertyNames(from))
      // a getter is never a route and must not run
      if (Object.getOwnPropertyDescriptor(from, name)?.value) methods.add(name);
  return [...methods].flatMap((method) => {
    const handler = prototype[method];
    if (
      typeof handler !== 'function' ||
      Reflect.getMetadata(METHOD_METADATA, handler) === undefined
    )
      return [];
    const verb = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod;
    return [
      {
        controller: controller.name,
        method,
        write: verb !== RequestMethod.GET,
        access: gatewayAccessOf(handler, controller),
      },
    ];
  });
}

type Placement = { area: CapabilityArea; level: CapabilityLevel };
const PLACEMENTS = new Map<string, Placement>();
for (const area of CAPABILITY_AREAS)
  for (const [level, selectors] of Object.entries(area.routes))
    for (const selector of selectors) {
      if (PLACEMENTS.has(selector)) throw new Error(`${selector} is in two capability areas`);
      PLACEMENTS.set(selector, { area, level: level as CapabilityLevel });
    }

/** where a route belongs; `undefined` = nobody placed it, which the test refuses */
export function placeRoute(route: ApiRoute): Placement | 'outside' | undefined {
  // a route without a person behind it: a webhook, a page of the widget, another service
  if (route.access.public || (route.access.service && !route.access.roles)) return 'outside';
  const exact = `${route.controller}.${route.method}`;
  if (OUTSIDE_THE_TABLE[exact]) return 'outside';
  return (
    PLACEMENTS.get(exact) ??
    PLACEMENTS.get(`${route.controller}:${route.write ? 'write' : 'read'}`) ??
    PLACEMENTS.get(route.controller) ??
    (OUTSIDE_THE_TABLE[route.controller] ? 'outside' : undefined)
  );
}

/** the roles of the table that pass the decorator of a route */
export function rolesOf(route: ApiRoute, by: CapabilityArea['by']): TableRole[] {
  const allowed = route.access.roles ?? [];
  return [...BASE_ROLES, ...ADD_ON_ROLES].filter((role) =>
    by === 'token'
      ? TOKEN_ROLES[role].some((item) => allowed.includes(item))
      : allowed.includes(role),
  );
}

function scopeOf(area: CapabilityArea, role: TableRole): CapabilityScope {
  if (area.scope !== 'role') return area.scope;
  return role === 'agent' ? 'own' : role === 'supervisor' ? 'team' : 'tenant';
}

export interface RoleCapability {
  id: string;
  group: string;
  /** the highest level each role reaches; a role that is missing cannot open it */
  roles: Partial<Record<TableRole, { level: CapabilityLevel; scope: CapabilityScope }>>;
}

const RANK: Record<CapabilityLevel, number> = { view: 0, use: 1, manage: 2 };

/** some routes are mounted always and refuse everyone by a switch of the deployment */
export function closedRoutes(on: {
  qmHumanEvaluation: boolean;
  supervisorPlayback: boolean;
}): ReadonlySet<string> {
  return new Set([
    ...(on.qmHumanEvaluation ? [] : ['QmEvaluationController']),
    on.supervisorPlayback ? 'RecordingController.playback' : 'RecordingPlaybackController',
  ]);
}

/** the table for the controllers this deployment mounts; an area whose feature is off is not there */
export function roleCapabilities(
  controllers: readonly ControllerClass[],
  closed: ReadonlySet<string> = new Set(),
): RoleCapability[] {
  const table = new Map<string, RoleCapability>();
  for (const route of controllers.flatMap(controllerRoutes)) {
    if (closed.has(route.controller) || closed.has(`${route.controller}.${route.method}`)) continue;
    const placement = placeRoute(route);
    if (!placement || placement === 'outside') continue;
    const { area, level } = placement;
    const entry = table.get(area.id) ?? { id: area.id, group: area.group, roles: {} };
    table.set(area.id, entry);
    for (const role of rolesOf(route, area.by)) {
      const current = entry.roles[role];
      if (!current || RANK[level] > RANK[current.level])
        entry.roles[role] = { level, scope: scopeOf(area, role) };
    }
  }
  return CAPABILITY_AREAS.flatMap(({ id }) => table.get(id) ?? []);
}
