import { Prisma } from '@d-contact/db';

/**
 * #1321 (AM6): where the configuration history reads from. Every settings module keeps its own audit table; a source
 * says how to read one as a common row and what may be shown of it. A module that adds a settings page adds its source
 * here in the same PR.
 *
 * `fields` is the allow list of what a change may show: `value` shows before and after, `name` only says that it
 * changed (long text, ids of other things, secrets, personal data). A field that is not listed is reported as `other`,
 * so a key added to an audit later never leaks its value; only `TECHNICAL_FIELDS` are passed over in silence.
 */
export interface AuditSource {
  id: string;
  module: ConfigHistoryModule;
  table: string;
  /** SQL for the time of the change; a column without time zone holds UTC */
  at: string;
  actor: string;
  /** SQL conditions that leave only real changes of settings */
  where?: string;
  /** the stored action → what the page calls it and which kind of thing it is about */
  actions: Readonly<Record<string, readonly [action: string, objectType: ConfigObjectType]>>;
  action?: string;
  /** SQL for the id of the changed thing, as text */
  objectId: string;
  /** SQL for the name it had then, when the audit keeps one; the current name wins */
  name?: string;
  before?: string;
  after?: string;
  /** SQL for a text[] of changed fields, when the table has it; else before and after are compared */
  keys?: string;
  /** SQL for a reason an Admin wrote; reason codes are not shown */
  reason?: string;
  fields: Readonly<Record<string, 'value' | 'name'>>;
}

/** snapshot fields that are no setting: they follow from the save itself */
export const TECHNICAL_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'revision',
  'createdAt',
  'updatedAt',
  'updatedByUserId',
  'inUse',
  // merged into the fields around it
  'defaults',
]);

export const CONFIG_HISTORY_MODULES = [
  'routing',
  'people',
  'organization',
  'security',
  'channels',
  'hours',
  'dispositions',
  'prompts',
  'flows',
  'embedding',
  'menu',
  'quality',
  'wfm',
] as const;
export type ConfigHistoryModule = (typeof CONFIG_HISTORY_MODULES)[number];

/** type → the table and SQL of its current name; `null` = it has no name of its own */
export const CONFIG_OBJECTS = {
  queue: ['queues', 'name'],
  skill: ['skills', 'name'],
  destination: ['voice_destinations', 'destination'],
  user: ['users', 'display_name'],
  organization: null,
  team: ['teams', 'name'],
  notReadyReasons: null,
  agentPolicy: null,
  crmUrl: null,
  accountPolicy: null,
  webchatWidget: ['webchat_widgets', 'display_name'],
  lineChannel: ['line_channels', 'display_name'],
  chatSettings: null,
  businessHours: ['business_hours', 'name'],
  closureSet: ['business_closure_sets', 'name'],
  // both languages: the page does not know which one this tenant works in
  disposition: [
    'dispositions',
    "CASE WHEN name_th = name_en THEN name_th ELSE name_th || ' / ' || name_en END",
  ],
  dispositionSet: ['disposition_sets', 'name'],
  inboundBlock: ['inbound_block_rules', 'value'],
  prompt: ['prompt_assets', 'name'],
  flow: ['flows', 'name'],
  automationEndpoint: ['flow_connections', 'name'],
  automationBot: ['automation_participants', 'name'],
  dataTable: ['flow_data_tables', 'name'],
  embedOrigin: ['tenant_embed_origins', 'origin'],
  menuPins: null,
  qmForm: ['qm_forms', 'name'],
  wfmSchedule: ['wfm_schedules', 'name'],
} as const satisfies Record<string, readonly [table: string, column: string] | null>;
export type ConfigObjectType = keyof typeof CONFIG_OBJECTS;

const utc = (column: string) => `a.${column} AT TIME ZONE 'UTC'`;
/** a save that changed nothing is audited too, but is not a change */
const hasKeys = `(a.action = 'CREATED' OR cardinality(a.changed_keys) > 0)`;
const snapshotName = (key: string) => `coalesce(a.after->>'${key}', a.before->>'${key}')`;

export const CONFIG_AUDIT_SOURCES: readonly AuditSource[] = [
  {
    id: 'queue',
    module: 'routing',
    table: 'queue_audit_events',
    at: utc('created_at'),
    actor: 'a.actor_user_id',
    actions: {
      QUEUE_CREATED: ['created', 'queue'],
      QUEUE_UPDATED: ['updated', 'queue'],
      QUEUE_ENABLED: ['enabled', 'queue'],
      QUEUE_DISABLED: ['disabled', 'queue'],
      DIRECT_DESTINATION_SET: ['destinationSet', 'queue'],
    },
    objectId: 'a.queue_id::text',
    name: `coalesce(a.details->'after'->>'name', a.details->'before'->>'name')`,
    where: `NOT (a.details ? 'before' AND a.details->'before' IS NOT DISTINCT FROM a.details->'after')`,
    before: `a.details->'before'`,
    // the skills and the direct number are written without a before
    after: `CASE WHEN a.details ? 'after' THEN a.details->'after' ELSE a.details - 'reason' - 'commandId' - 'changed' END`,
    // rows of this policy before AM6 name all its fields and not which one changed
    keys: `CASE WHEN a.details->>'changed' = 'qmPolicy' AND NOT a.details ? 'before' THEN ARRAY['qmPolicy'] END`,
    reason: `a.details->>'reason'`,
    fields: {
      name: 'value',
      isActive: 'value',
      priority: 'value',
      slaThresholdSec: 'value',
      maxWaitSec: 'value',
      offerTimeoutSec: 'value',
      offerCooldownSec: 'value',
      recordingEnabled: 'value',
      transcriptionMode: 'value',
      transcriptionLanguage: 'value',
      transcriptionMaxAttempts: 'value',
      autoQmEnabled: 'value',
      qmPolicy: 'name',
      routingStrategy: 'name',
      offerTimeoutAction: 'name',
      maxWaitAction: 'name',
      recordingRetentionDays: 'value',
      recordingDownloadAllowed: 'value',
      recordingAgentSelfAccess: 'value',
      recordingPauseResumeEnabled: 'value',
      recordingAnnouncement: 'name',
      recordingAnnouncementLanguage: 'name',
      recordingChannelLayout: 'name',
      requiredSkills: 'name',
      destination: 'name',
    },
  },
  {
    id: 'voice',
    module: 'routing',
    table: 'voice_config_audit',
    at: 'a.created_at',
    actor: 'a.actor_user_id',
    where: `a.outcome = 'SUCCEEDED'`,
    actions: {
      QUEUE_CREATE: ['created', 'queue'],
      QUEUE_UPDATE: ['updated', 'queue'],
      QUEUE_REQUIRED_SKILLS_REPLACE: ['skillsChanged', 'queue'],
      SKILL_CREATE: ['created', 'skill'],
      AGENT_SKILLS_REPLACE: ['skillsChanged', 'user'],
      DESTINATION_BINDING_UPDATE: ['updated', 'destination'],
    },
    objectId: 'a.resource_id::text',
    keys: 'a.changed_keys',
    fields: {
      name: 'name',
      code: 'name',
      teamId: 'name',
      isActive: 'name',
      recordingEnabled: 'name',
      recordingPauseEnabled: 'name',
      transcription: 'name',
      distribution: 'name',
      hours: 'name',
      transfers: 'name',
      queueId: 'name',
      voiceWrapupPolicy: 'name',
      items: 'name',
    },
  },
  {
    // an account change is accepted by the Admin and finished by a worker. The accepted row is the change; when the
    // worker refuses or takes it back, its own row (without a command) says so
    id: 'people',
    module: 'people',
    table: 'voice_config_audit',
    at: 'a.created_at',
    actor: 'a.actor_user_id',
    where: `CASE WHEN a.command_id IS NULL AND a.action <> 'ACTIVATE_TENANT_USER' THEN a.outcome = 'REJECTED' ELSE a.outcome IN ('ACCEPTED', 'SUCCEEDED') END`,
    action: `CASE WHEN a.command_id IS NULL AND a.outcome = 'REJECTED' THEN a.action || ':REJECTED' ELSE a.action END`,
    actions: {
      CREATE_TENANT_USER: ['invited', 'user'],
      RESEND_TENANT_INVITATION: ['inviteResent', 'user'],
      RECONCILE_TENANT_INVITATION: ['inviteChecked', 'user'],
      ACTIVATE_TENANT_USER: ['activated', 'user'],
      PEOPLE_TEAM_CHANGE: ['teamChanged', 'user'],
      UPDATE_PROFILE: ['profileUpdated', 'user'],
      DISABLE_TENANT_USER: ['disabled', 'user'],
      ENABLE_ACCOUNT: ['enabled', 'user'],
      'UPDATE_PROFILE:REJECTED': ['profileUpdateFailed', 'user'],
      'DISABLE_TENANT_USER:REJECTED': ['disableFailed', 'user'],
      'ENABLE_ACCOUNT:REJECTED': ['enableFailed', 'user'],
    },
    objectId: 'a.resource_id::text',
    // the stored keys are steps of the account process; the action already says what happened
    fields: {},
  },
  {
    id: 'core',
    module: 'organization',
    table: 'tenant_core_config_audits',
    at: 'a.created_at',
    actor: 'a.actor_user_id',
    actions: {
      ORGANIZATION_UPDATE: ['updated', 'organization'],
      TEAM_CREATE: ['created', 'team'],
      TEAM_RENAME: ['renamed', 'team'],
      TEAM_DEACTIVATE: ['disabled', 'team'],
      NOT_READY_REASONS_UPDATE: ['updated', 'notReadyReasons'],
    },
    objectId: 'a.resource_id::text',
    name: `coalesce(a.after_values->>'name', a.before_values->>'name')`,
    before: `a.before_values || coalesce(nullif(a.before_values->'defaults', 'null'), '{}')`,
    after: `a.after_values || coalesce(nullif(a.after_values->'defaults', 'null'), '{}')`,
    fields: {
      displayName: 'value',
      locale: 'value',
      timeZone: 'value',
      name: 'value',
      isActive: 'value',
      reasons: 'name',
    },
  },
  {
    id: 'agentPolicy',
    module: 'organization',
    table: 'tenant_agent_policy_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    action: `'UPDATED'`,
    actions: { UPDATED: ['updated', 'agentPolicy'] },
    objectId: 'a.tenant_id::text',
    before: 'a.before',
    after: 'a.after',
    keys: 'a.changed_keys',
    fields: { missedOfferLimit: 'value', notReadyReasonRequired: 'value' },
  },
  {
    id: 'crmUrl',
    module: 'embedding',
    table: 'tenant_crm_url_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    action: `'UPDATED'`,
    actions: { UPDATED: ['updated', 'crmUrl'] },
    objectId: 'a.tenant_id::text',
    before: 'a.before',
    after: 'a.after',
    keys: 'a.changed_keys',
    // the template may carry a key of the customer's CRM: the page says that it changed, not what it held
    fields: { urlTemplate: 'name', openOn: 'value' },
  },
  {
    id: 'accountPolicy',
    module: 'security',
    table: 'tenant_account_policy_audit_events',
    at: utc('occurred_at'),
    actor: 'a.actor_user_id',
    action: `'UPDATED'`,
    actions: { UPDATED: ['updated', 'accountPolicy'] },
    objectId: 'a.tenant_id::text',
    before: 'a.before',
    after: 'a.after',
    reason: 'a.reason',
    fields: { emailChange: 'value', mfaRequired: 'value' },
  },
  {
    id: 'webchat',
    module: 'channels',
    table: 'webchat_widget_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    where: hasKeys,
    actions: { CREATED: ['created', 'webchatWidget'], UPDATED: ['updated', 'webchatWidget'] },
    objectId: 'a.widget_id::text',
    name: snapshotName('displayName'),
    before: 'a.before',
    after: 'a.after',
    keys: 'a.changed_keys',
    fields: {
      displayName: 'value',
      enabled: 'value',
      idleTimeoutSec: 'value',
      queueId: 'name',
      allowedOrigins: 'name',
      greetingTh: 'name',
      greetingEn: 'name',
      icon: 'name',
    },
  },
  {
    id: 'line',
    module: 'channels',
    table: 'line_channel_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    where: hasKeys,
    actions: { CREATED: ['created', 'lineChannel'], UPDATED: ['updated', 'lineChannel'] },
    objectId: 'a.channel_id::text',
    name: snapshotName('displayName'),
    before: 'a.before',
    after: 'a.after',
    keys: 'a.changed_keys',
    fields: {
      displayName: 'value',
      enabled: 'value',
      idleTimeoutSec: 'value',
      queueId: 'name',
      lineChannelId: 'name',
      autoReplyText: 'name',
      channelSecret: 'name',
      accessToken: 'name',
      icon: 'name',
    },
  },
  {
    id: 'chatSettings',
    module: 'channels',
    table: 'tenant_chat_settings_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    where: hasKeys,
    actions: { CREATED: ['updated', 'chatSettings'], UPDATED: ['updated', 'chatSettings'] },
    objectId: 'a.tenant_id::text',
    before: 'a.before',
    after: 'a.after',
    keys: 'a.changed_keys',
    fields: { maxChatsPerAgent: 'value' },
  },
  {
    id: 'businessHours',
    module: 'hours',
    table: 'business_hours_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    actions: {
      SCHEDULE_CREATED: ['created', 'businessHours'],
      SCHEDULE_UPDATED: ['updated', 'businessHours'],
      SCHEDULE_DELETED: ['deleted', 'businessHours'],
      CLOSURE_SET_CREATED: ['created', 'closureSet'],
      CLOSURE_SET_UPDATED: ['updated', 'closureSet'],
      CLOSURE_SET_DELETED: ['deleted', 'closureSet'],
    },
    objectId: 'a.target_id::text',
    name: snapshotName('name'),
    before: 'a.before',
    after: 'a.after',
    fields: {
      name: 'value',
      timezone: 'value',
      status: 'name',
      weekly: 'name',
      closureSetId: 'name',
      closures: 'name',
    },
  },
  {
    id: 'dispositions',
    module: 'dispositions',
    table: 'disposition_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    actions: {
      DISPOSITION_CREATED: ['created', 'disposition'],
      DISPOSITION_UPDATED: ['updated', 'disposition'],
      SET_CREATED: ['created', 'dispositionSet'],
      SET_UPDATED: ['updated', 'dispositionSet'],
      SET_DELETED: ['deleted', 'dispositionSet'],
      SET_MADE_DEFAULT: ['madeDefault', 'dispositionSet'],
      QUEUE_BINDING_SAVED: ['updated', 'queue'],
    },
    objectId: 'a.target_id::text',
    name: `coalesce(${snapshotName('name')}, ${snapshotName('nameTh')})`,
    before: 'a.before',
    after: 'a.after',
    fields: {
      name: 'value',
      nameTh: 'value',
      nameEn: 'value',
      code: 'value',
      category: 'value',
      enabled: 'value',
      required: 'value',
      wrapupLimitSec: 'value',
      outcomeKind: 'name',
      items: 'name',
      setId: 'name',
      defaultDispositionId: 'name',
      defaultSetId: 'name',
      noteTemplate: 'name',
    },
  },
  {
    id: 'inboundBlocks',
    module: 'routing',
    table: 'inbound_block_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    actions: { CREATED: ['created', 'inboundBlock'], DELETED: ['deleted', 'inboundBlock'] },
    objectId: 'a.rule_id::text',
    name: snapshotName('value'),
    before: 'a.before',
    after: 'a.after',
    fields: { value: 'value', kind: 'name', effect: 'name', reason: 'value', expiresAt: 'value' },
  },
  {
    id: 'prompts',
    module: 'prompts',
    table: 'prompt_asset_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    actions: {
      UPLOADED: ['created', 'prompt'],
      RENAMED: ['renamed', 'prompt'],
      DELETED: ['deleted', 'prompt'],
    },
    objectId: 'a.prompt_asset_id::text',
    name: snapshotName('name'),
    before: 'a.before',
    after: 'a.after',
    fields: { name: 'value', language: 'value' },
  },
  {
    // saving a draft changes nothing for a customer: only what goes live is listed
    id: 'flows',
    module: 'flows',
    table: 'flow_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    actions: {
      CREATED: ['created', 'flow'],
      UPDATED: ['updated', 'flow'],
      PUBLISHED: ['published', 'flow'],
      ENTRY_BOUND: ['entryBound', 'flow'],
      ENTRY_UNBOUND: ['entryUnbound', 'flow'],
    },
    // business hours are audited twice: the copy on the flow would show the same change again
    where: `NOT (a.detail ? 'businessHoursId' OR a.detail ? 'businessHoursIds')
      AND NOT (a.action = 'UPDATED' AND a.detail->'before' IS NOT DISTINCT FROM a.detail->'after')`,
    objectId: 'a.flow_id::text',
    name: `coalesce(a.detail->'after'->>'name', a.detail->>'name')`,
    before: `CASE WHEN a.action = 'UPDATED' THEN a.detail->'before' WHEN a.action = 'PUBLISHED' THEN jsonb_build_object('version', a.detail->'previousVersion') END`,
    after: `CASE WHEN a.action = 'UPDATED' THEN a.detail->'after' WHEN a.action = 'PUBLISHED' THEN jsonb_build_object('version', a.detail->'version') END`,
    fields: { name: 'value', version: 'value', description: 'name' },
  },
  {
    // #1331: endpoints of bots and API steps; the address and the secret are only named
    id: 'automationEndpoints',
    module: 'flows',
    table: 'automation_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    where: `a.target_kind = 'CONNECTION'
      AND NOT (a.action = 'UPDATED' AND (a.before - 'revision') IS NOT DISTINCT FROM (a.after - 'revision'))`,
    actions: {
      CREATED: ['created', 'automationEndpoint'],
      UPDATED: ['updated', 'automationEndpoint'],
      SECRET_ROTATED: ['secretRotated', 'automationEndpoint'],
    },
    objectId: 'a.target_id::text',
    name: snapshotName('name'),
    before: `a.before - 'revision'`,
    after: `a.after - 'revision'`,
    fields: {
      name: 'value',
      baseUrl: 'name',
      timeoutMs: 'value',
      enabled: 'value',
      secretHint: 'name',
    },
  },
  {
    // #1331: bots; the script, the endpoint and what is masked are only named
    id: 'automationBots',
    module: 'flows',
    table: 'automation_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    where: `a.target_kind = 'PARTICIPANT'
      AND NOT (a.action = 'UPDATED' AND (a.before - 'revision') IS NOT DISTINCT FROM (a.after - 'revision'))`,
    actions: {
      CREATED: ['created', 'automationBot'],
      UPDATED: ['updated', 'automationBot'],
    },
    objectId: 'a.target_id::text',
    name: snapshotName('name'),
    before: `a.before - 'revision' - 'kind'`,
    after: `a.after - 'revision' - 'kind'`,
    fields: {
      name: 'value',
      connectionId: 'name',
      script: 'name',
      redact: 'name',
      monthlySessionLimit: 'value',
      enabled: 'value',
    },
  },
  {
    // #1372 6f data tables flows look up; their rows are never audited, only how many there are
    id: 'dataTables',
    module: 'flows',
    table: 'flow_data_table_audit_events',
    at: 'a.occurred_at',
    actor: 'a.actor_user_id',
    where: `NOT (a.action = 'UPDATED' AND a.before IS NOT DISTINCT FROM a.after)`,
    actions: {
      CREATED: ['created', 'dataTable'],
      UPDATED: ['updated', 'dataTable'],
      DELETED: ['deleted', 'dataTable'],
    },
    objectId: 'a.table_id::text',
    name: snapshotName('name'),
    before: 'a.before',
    after: 'a.after',
    fields: { name: 'value', description: 'name', columns: 'name', rowCount: 'value' },
  },
  {
    id: 'embedOrigins',
    module: 'embedding',
    table: 'tenant_embed_origin_audit_events',
    at: utc('occurred_at'),
    actor: 'a.actor_user_id',
    where: `NOT (a.action = 'UPDATED' AND (a.before - 'revision') IS NOT DISTINCT FROM (a.after - 'revision'))`,
    actions: {
      CREATED: ['created', 'embedOrigin'],
      UPDATED: ['updated', 'embedOrigin'],
      ENABLED: ['enabled', 'embedOrigin'],
      DISABLED: ['disabled', 'embedOrigin'],
      DELETED: ['deleted', 'embedOrigin'],
      SCREEN_POP_CHANGED: ['updated', 'embedOrigin'],
    },
    objectId: 'a.origin_id::text',
    name: snapshotName('origin'),
    before: `a.before - 'revision'`,
    after: `a.after - 'revision'`,
    reason: 'a.reason',
    fields: { origin: 'value', label: 'value', enabled: 'value', screenPopLevel: 'name' },
  },
  {
    id: 'menu',
    module: 'menu',
    table: 'navigation_audit_events',
    at: utc('created_at'),
    actor: 'a.actor_user_id',
    actions: { TENANT_DEFAULT_PINS_UPDATED: ['updated', 'menuPins'] },
    objectId: 'a.tenant_id::text',
    fields: {},
  },
  {
    id: 'qmForms',
    module: 'quality',
    table: 'qm_audit_events',
    at: 'a.created_at',
    actor: 'a.actor_user_id',
    // the rows of every interaction are in this table: the index starts with the type of the resource
    where: `a.resource_type = 'QM_FORM_VERSION'`,
    actions: { FORM_VERSION_PUBLISHED: ['published', 'qmForm'] },
    objectId: `a.details->>'formId'`,
    after: `jsonb_build_object('version', a.details->'version')`,
    fields: { version: 'value' },
  },
  {
    id: 'wfmSchedules',
    module: 'wfm',
    table: 'wfm_publish_history',
    at: 'a.published_at',
    actor: 'a.published_by_user_id',
    action: `'PUBLISHED'`,
    actions: { PUBLISHED: ['published', 'wfmSchedule'] },
    objectId: 'a.schedule_id::text',
    after: `jsonb_build_object('version', a.version, 'shiftCount', a.shift_count)`,
    fields: { version: 'value', shiftCount: 'value' },
  },
];

export interface ConfigHistoryFilter {
  tenantId: string;
  module?: ConfigHistoryModule;
  actorUserId?: string;
  objectId?: string;
  from?: Date;
  to?: Date;
  /** the last row already shown; `at` has microseconds, which a Date would lose */
  before?: { at: string; key: string };
}

/** The newest `limit` changes of one source. Only fixed text of this file goes into the SQL; values are parameters. */
export function configAuditSql(
  source: AuditSource,
  filter: ConfigHistoryFilter,
  limit: number,
): Prisma.Sql {
  const raw = Prisma.raw;
  const action = source.action ?? 'a.action::text';
  const key = `'${source.id}:' || a.id::text`;
  const when = [
    Prisma.sql`a.tenant_id = ${filter.tenantId}::uuid`,
    Prisma.sql`${raw(action)} IN (${Prisma.join(Object.keys(source.actions))})`,
    ...(source.where ? [raw(`(${source.where})`)] : []),
    ...(filter.actorUserId ? [Prisma.sql`${raw(source.actor)} = ${filter.actorUserId}::uuid`] : []),
    ...(filter.objectId ? [Prisma.sql`${raw(source.objectId)} = ${filter.objectId}`] : []),
    ...(filter.from
      ? [Prisma.sql`${raw(source.at)} >= ${filter.from.toISOString()}::timestamptz`]
      : []),
    ...(filter.to ? [Prisma.sql`${raw(source.at)} < ${filter.to.toISOString()}::timestamptz`] : []),
    ...(filter.before
      ? [
          Prisma.sql`(${raw(source.at)}, (${raw(key)}) COLLATE "C") < (${filter.before.at}::timestamptz, ${filter.before.key})`,
        ]
      : []),
  ];
  return Prisma.sql`(SELECT (${raw(source.at)})::timestamptz AS at, (${raw(key)}) COLLATE "C" AS key,
      ${source.id}::text AS source, ${raw(source.actor)} AS actor_id, ${raw(action)} AS action,
      ${raw(source.objectId)} AS object_id, (${raw(source.name ?? 'NULL')})::text AS name,
      (${raw(source.before ?? 'NULL')})::jsonb AS before, (${raw(source.after ?? 'NULL')})::jsonb AS after,
      (${raw(source.keys ?? 'NULL')})::text[] AS keys, (${raw(source.reason ?? 'NULL')})::text AS reason
    FROM ${raw(source.table)} a WHERE ${Prisma.join(when, ' AND ')}
    ORDER BY 1 DESC, 2 DESC LIMIT ${limit})`;
}
