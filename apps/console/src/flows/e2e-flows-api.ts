/**
 * #1201: an in-memory Flow API for the e2e harness and UI review (`?view=flows&harness=1`).
 * It follows the real API's rules that the screens depend on: one draft per flow, compile before publish,
 * revision checks on entry points, and schedules in use cannot go back to draft.
 */
import { compileFlow, type FlowDocumentV1 } from '@d-contact/flow-engine';
import {
  FlowApiError,
  entryFamily,
  type BusinessHoursSchedule,
  type FlowApi,
  type FlowEntry,
  type FlowSummary,
  type FlowRunDetail,
  type FlowVersionDetail,
} from './api.js';
import {
  PROMPT_GREETING_EN,
  PROMPT_GREETING_TH,
  PROMPT_MENU_TH,
  createFakePromptApi,
} from './e2e-prompts-api.js';
import { createFakeAutomationApi } from './e2e-automation-api.js';
import { createFakeDataTableApi } from './e2e-data-tables-api.js';
import { sampleRuns, summarizeRuns } from './e2e-flows-runs.js';

const QUEUE_GENERAL = '11111111-1111-4111-8111-111111111111';
const QUEUE_BILLING = '22222222-2222-4222-8222-222222222222';
const HOURS = '33333333-3333-4333-8333-333333333333';

export const sampleDocument: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [
    { key: 'topic', type: 'string', label: 'Topic', showToAgent: true, reportable: true },
  ],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [
    {
      nodeId: 'greet',
      type: 'PLAY',
      label: 'Greeting',
      config: {
        text: {
          th: 'สวัสดีค่ะ', // allow-thai: sample greeting in the review harness
          en: 'Hello',
        },
      },
    },
    {
      nodeId: 'hours',
      type: 'CONDITION',
      label: 'Open now?',
      config: { kind: 'BUSINESS_HOURS', scheduleId: HOURS },
    },
    {
      nodeId: 'menu',
      type: 'COLLECT',
      label: 'Main menu',
      config: {
        mode: 'QUICK_REPLY',
        prompt: { th: 'ต้องการติดต่อเรื่องอะไรคะ', en: 'How can we help?' }, // allow-thai: sample prompt in the review harness
        options: [
          { portId: 'billing', label: { th: 'บิล', en: 'Billing' } }, // allow-thai: sample option in the review harness
          { portId: 'other', label: { th: 'อื่น ๆ', en: 'Other' } }, // allow-thai: sample option in the review harness
        ],
        assign: 'topic',
        timeoutSec: 300,
        maxAttempts: 2,
      },
    },
    {
      nodeId: 'toBilling',
      type: 'QUEUE',
      label: 'Billing queue',
      config: { queue: { value: QUEUE_BILLING } },
    },
    {
      nodeId: 'toGeneral',
      type: 'QUEUE',
      label: 'General queue',
      config: { queue: { value: QUEUE_GENERAL } },
    },
    {
      nodeId: 'closed',
      type: 'END',
      label: 'Closed',
      config: {
        text: {
          th: 'ขณะนี้อยู่นอกเวลาทำการ', // allow-thai: sample closing text in the review harness
          en: 'We are closed',
        },
      },
    },
    { nodeId: 'end', type: 'END', config: {} },
  ],
  edges: [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'greet' } },
    { edgeId: 'e2', source: { nodeId: 'greet', portId: 'next' }, target: { nodeId: 'hours' } },
    { edgeId: 'e3', source: { nodeId: 'hours', portId: 'open' }, target: { nodeId: 'menu' } },
    { edgeId: 'e4', source: { nodeId: 'hours', portId: 'closed' }, target: { nodeId: 'closed' } },
    {
      edgeId: 'e5',
      source: { nodeId: 'menu', portId: 'billing' },
      target: { nodeId: 'toBilling' },
    },
    { edgeId: 'e6', source: { nodeId: 'menu', portId: 'other' }, target: { nodeId: 'toGeneral' } },
    {
      edgeId: 'e7',
      source: { nodeId: 'menu', portId: 'noMatch' },
      target: { nodeId: 'toGeneral' },
    },
    { edgeId: 'e8', source: { nodeId: 'menu', portId: 'timeout' }, target: { nodeId: 'end' } },
    {
      edgeId: 'e9',
      source: { nodeId: 'toBilling', portId: 'failed' },
      target: { nodeId: 'closed' },
    },
  ],
  settings: { fallbackNodeId: 'toGeneral' },
};

/** a voice flow with every step of a call, using the sample files of the prompt library */
export const sampleVoiceDocument: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'VOICE',
  variables: [{ key: 'memberNo', type: 'string', label: 'Member number', showToAgent: true }],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [
    {
      nodeId: 'greet',
      type: 'PLAY',
      label: 'Greeting',
      config: { audio: { th: [PROMPT_GREETING_TH], en: [PROMPT_GREETING_EN] } },
    },
    {
      nodeId: 'menu',
      type: 'COLLECT',
      label: 'Main menu',
      config: {
        mode: 'MENU',
        audio: { th: [PROMPT_MENU_TH] },
        options: [
          { portId: 'member', key: '1', label: 'Members' },
          { portId: 'other', key: '0', label: 'Talk to an agent' },
        ],
        timeoutSec: 5,
        maxAttempts: 2,
      },
    },
    {
      nodeId: 'number',
      type: 'COLLECT',
      label: 'Member number',
      config: {
        mode: 'DIGITS',
        audio: { th: [PROMPT_MENU_TH] },
        assign: 'memberNo',
        minDigits: 4,
        maxDigits: 6,
        terminator: '#',
        interDigitSec: 3,
        timeoutSec: 5,
        maxAttempts: 2,
      },
    },
    {
      nodeId: 'toAgent',
      type: 'QUEUE',
      label: 'Service queue',
      config: {
        queue: { value: QUEUE_GENERAL },
        waiting: { maxWaitSec: 300, timeoutAudio: { en: [PROMPT_GREETING_EN] } },
      },
    },
    { nodeId: 'end', type: 'END', config: {} },
  ],
  edges: [
    { edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'greet' } },
    { edgeId: 'e2', source: { nodeId: 'greet', portId: 'next' }, target: { nodeId: 'menu' } },
    { edgeId: 'e3', source: { nodeId: 'menu', portId: 'member' }, target: { nodeId: 'number' } },
    { edgeId: 'e4', source: { nodeId: 'menu', portId: 'other' }, target: { nodeId: 'toAgent' } },
    { edgeId: 'e5', source: { nodeId: 'menu', portId: 'noMatch' }, target: { nodeId: 'toAgent' } },
    { edgeId: 'e6', source: { nodeId: 'menu', portId: 'timeout' }, target: { nodeId: 'end' } },
    { edgeId: 'e7', source: { nodeId: 'number', portId: 'done' }, target: { nodeId: 'toAgent' } },
    {
      edgeId: 'e8',
      source: { nodeId: 'number', portId: 'noMatch' },
      target: { nodeId: 'toAgent' },
    },
    {
      edgeId: 'e9',
      source: { nodeId: 'number', portId: 'timeout' },
      target: { nodeId: 'toAgent' },
    },
    { edgeId: 'e10', source: { nodeId: 'toAgent', portId: 'failed' }, target: { nodeId: 'end' } },
  ],
  settings: { fallbackNodeId: 'toAgent' },
};

const starter: FlowDocumentV1 = {
  schemaVersion: 'FLOW_AUTHORING_V1',
  family: 'CHAT',
  variables: [],
  trigger: { nodeId: 'start', type: 'TRIGGER' },
  nodes: [{ nodeId: 'end', type: 'END', config: {} }],
  edges: [{ edgeId: 'e1', source: { nodeId: 'start', portId: 'next' }, target: { nodeId: 'end' } }],
  settings: { fallbackNodeId: 'end' },
};

interface StoredFlow {
  summary: Omit<FlowSummary, 'entries' | 'publishedVersion' | 'draftVersion'>;
  versions: FlowVersionDetail[];
}

export function createFakeFlowApi(options: { canEdit?: boolean } = {}): FlowApi {
  const canEdit = options.canEdit ?? true;
  const automation = createFakeAutomationApi(canEdit);
  const dataTables = createFakeDataTableApi(canEdit);
  let clock = Date.parse('2026-12-13T09:00:00Z');
  const now = () => new Date((clock += 60_000)).toISOString();
  let ids = 100;
  const id = () => `00000000-0000-4000-8000-${String(ids++).padStart(12, '0')}`;
  const flows: StoredFlow[] = [];
  const entries: FlowEntry[] = [
    { kind: 'WEBCHAT_WIDGET', id: id(), name: 'Website', enabled: true, flowId: null, revision: 1 },
    {
      kind: 'LINE_CHANNEL',
      id: id(),
      name: 'LINE @shop',
      enabled: true,
      flowId: null,
      revision: 1,
    },
    {
      kind: 'VOICE_DESTINATION',
      id: id(),
      name: '021000011',
      enabled: true,
      flowId: null,
      revision: 1,
    },
  ];
  const schedules: BusinessHoursSchedule[] = [
    {
      id: HOURS,
      name: 'Office hours',
      timezone: 'Asia/Bangkok',
      status: 'ACTIVE',
      updatedAt: now(),
      usedBy: [],
      weekly: [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '18:00' })),
    },
  ];
  const sample: StoredFlow = {
    summary: {
      id: id(),
      name: 'Main web chat',
      description: 'Greets, checks hours and routes by topic',
      family: 'CHAT',
      revision: 1,
      updatedAt: now(),
    },
    versions: [],
  };
  sample.versions.push(
    {
      id: id(),
      version: 2,
      status: 'DRAFT',
      note: '',
      updatedAt: now(),
      publishedAt: null,
      document: sampleDocument,
      diagnostics: [],
    },
    {
      id: id(),
      version: 1,
      status: 'PUBLISHED',
      note: 'First release',
      updatedAt: now(),
      publishedAt: now(),
      document: sampleDocument,
      diagnostics: [],
    },
  );
  flows.push(sample);
  flows.push({
    summary: {
      id: id(),
      name: 'Main line',
      description: 'Greets, offers a menu and takes a member number',
      family: 'VOICE',
      revision: 1,
      updatedAt: now(),
    },
    versions: [
      {
        id: id(),
        version: 1,
        status: 'DRAFT',
        note: '',
        updatedAt: now(),
        publishedAt: null,
        document: sampleVoiceDocument,
        diagnostics: [],
      },
    ],
  });
  entries[0]!.flowId = sample.summary.id;
  const published = sample.versions.find((v) => v.status === 'PUBLISHED')!;
  const runs: FlowRunDetail[] = sampleRuns({
    flowId: sample.summary.id,
    versionId: published.id,
    version: published.version,
    entryId: entries[0]!.id,
    newest: Date.now() - 5 * 60_000,
  });
  const runsOf = (flowId: string, query: { days?: number; versionId?: string }) => {
    const days = query.days ?? 7;
    if (!Number.isInteger(days) || days < 1 || days > 30) fail(400, 'VALIDATION_FAILED');
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const items = (flowId === sample.summary.id ? runs : []).filter(
      (run) => run.startedAt >= since && (!query.versionId || run.versionId === query.versionId),
    );
    return { days, since, items };
  };

  const fail = (status: number, code: string, diagnostics?: FlowVersionDetail['diagnostics']) => {
    throw new FlowApiError(status, code, undefined, diagnostics);
  };
  const find = (flowId: string) =>
    flows.find((flow) => flow.summary.id === flowId) ?? fail(404, 'NOT_FOUND');
  const view = (flow: StoredFlow): FlowSummary => ({
    ...flow.summary,
    publishedVersion: flow.versions.find((v) => v.status === 'PUBLISHED')?.version ?? null,
    draftVersion: flow.versions.find((v) => v.status === 'DRAFT')?.version ?? null,
    entries: entries.filter((entry) => entry.flowId === flow.summary.id),
  });
  const summaryOf = ({ document: _d, diagnostics: _g, ...rest }: FlowVersionDetail) => rest;
  const requireEdit = () => (canEdit ? undefined : fail(403, 'FORBIDDEN'));
  const usage = () => {
    for (const schedule of schedules)
      schedule.usedBy = flows
        .filter((flow) =>
          JSON.stringify(
            flow.versions.find((v) => v.status === 'PUBLISHED')?.document ?? {},
          ).includes(schedule.id),
        )
        .map((flow) => ({ id: flow.summary.id, name: flow.summary.name }));
  };
  usage();
  const delay = <T>(value: () => T) =>
    new Promise<T>((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(structuredClone(value()));
        } catch (error) {
          reject(error);
        }
      }, 120),
    );

  return {
    list: () => delay(() => ({ canEdit, flows: flows.map(view) })),
    options: () =>
      delay(() => ({
        queues: [
          { id: QUEUE_GENERAL, name: 'General', voice: true },
          { id: QUEUE_BILLING, name: 'Billing', voice: false },
        ],
        businessHours: schedules.map(({ id: scheduleId, name, status, timezone }) => ({
          id: scheduleId,
          name,
          status,
          timezone,
        })),
        entries,
        participants: automation.snapshot().participants.map((participant) => ({
          id: participant.id,
          name: participant.name,
          kind: participant.kind,
          enabled: participant.enabled,
          usable:
            participant.enabled &&
            (participant.kind === 'SIMULATOR' ||
              automation
                .snapshot()
                .connections.some(
                  (connection) => connection.id === participant.connectionId && connection.enabled,
                )),
          script: participant.script,
        })),
        connections: automation
          .snapshot()
          .connections.map(({ id: connectionId, name, enabled }) => ({
            id: connectionId,
            name,
            enabled,
          })),
        dataTables: dataTables
          .snapshot()
          .map(({ id: tableId, name, columns }) => ({ id: tableId, name, columns })),
      })),
    create: (body) =>
      delay(() => {
        requireEdit();
        if (flows.some((flow) => flow.summary.name === body.name)) fail(409, 'NAME_TAKEN');
        const flow: StoredFlow = {
          summary: {
            id: id(),
            name: body.name,
            description: body.description ?? '',
            family: body.family,
            revision: 1,
            updatedAt: now(),
          },
          versions: [
            {
              id: id(),
              version: 1,
              status: 'DRAFT',
              note: '',
              updatedAt: now(),
              publishedAt: null,
              document: body.document ?? { ...starter, family: body.family },
              diagnostics: [],
            },
          ],
        };
        flows.push(flow);
        return view(flow);
      }),
    detail: (flowId) =>
      delay(() => {
        const flow = find(flowId);
        return {
          canEdit,
          flow: view(flow),
          versions: flow.versions.map(summaryOf).sort((a, b) => b.version - a.version),
        };
      }),
    update: (flowId, body) =>
      delay(() => {
        requireEdit();
        const flow = find(flowId);
        if (flow.summary.revision !== body.expectedRevision) fail(409, 'REVISION_CONFLICT');
        flow.summary = {
          ...flow.summary,
          name: body.name ?? flow.summary.name,
          description: body.description ?? flow.summary.description,
          revision: flow.summary.revision + 1,
          updatedAt: now(),
        };
        return view(flow);
      }),
    version: (flowId, versionId) =>
      delay(() => {
        const version =
          find(flowId).versions.find((v) => v.id === versionId) ?? fail(404, 'NOT_FOUND');
        return {
          ...version,
          diagnostics: version.status === 'DRAFT' ? compileFlow(version.document).diagnostics : [],
        };
      }),
    saveDraft: (flowId, body) =>
      delay(() => {
        requireEdit();
        const draft =
          find(flowId).versions.find((v) => v.status === 'DRAFT') ?? fail(409, 'NO_DRAFT');
        if (body.expectedUpdatedAt && body.expectedUpdatedAt !== draft.updatedAt)
          fail(409, 'REVISION_CONFLICT');
        draft.document = body.document;
        draft.updatedAt = now();
        return { ...summaryOf(draft), diagnostics: compileFlow(body.document).diagnostics };
      }),
    createDraft: (flowId, fromVersionId) =>
      delay(() => {
        requireEdit();
        const flow = find(flowId);
        if (flow.versions.some((v) => v.status === 'DRAFT')) fail(409, 'DRAFT_EXISTS');
        const from = flow.versions.find((v) => v.id === fromVersionId) ?? fail(404, 'NOT_FOUND');
        const draft: FlowVersionDetail = {
          id: id(),
          version: Math.max(...flow.versions.map((v) => v.version)) + 1,
          status: 'DRAFT',
          note: '',
          updatedAt: now(),
          publishedAt: null,
          document: from.document,
          diagnostics: [],
        };
        flow.versions.push(draft);
        return summaryOf(draft);
      }),
    discardDraft: (flowId) =>
      delay(() => {
        requireEdit();
        const flow = find(flowId);
        const draft = flow.versions.find((v) => v.status === 'DRAFT') ?? fail(409, 'NO_DRAFT');
        if (!flow.versions.some((v) => v.status === 'PUBLISHED')) fail(409, 'NOT_PUBLISHED');
        flow.versions = flow.versions.filter((v) => v !== draft);
        return { discarded: draft.version };
      }),
    publish: (flowId, body) =>
      delay(() => {
        requireEdit();
        const flow = find(flowId);
        const target = body.versionId
          ? (flow.versions.find((v) => v.id === body.versionId) ?? fail(404, 'NOT_FOUND'))
          : (flow.versions.find((v) => v.status === 'DRAFT') ?? fail(409, 'NO_DRAFT'));
        const { diagnostics } = compileFlow(target.document);
        if (diagnostics.some((d) => d.severity === 'error'))
          fail(409, 'NOT_PUBLISHABLE', diagnostics);
        for (const version of flow.versions)
          if (version.status === 'PUBLISHED') version.status = 'ARCHIVED';
        target.status = 'PUBLISHED';
        target.note = body.note ?? target.note;
        target.publishedAt = target.publishedAt ?? now();
        target.updatedAt = now();
        usage();
        return { ...summaryOf(target), diagnostics };
      }),
    bindEntry: (kind, entryId, body) =>
      delay(() => {
        requireEdit();
        const entry =
          entries.find((e) => e.kind === kind && e.id === entryId) ?? fail(404, 'NOT_FOUND');
        if (entry.revision !== body.expectedRevision) fail(409, 'REVISION_CONFLICT');
        if (body.flowId) {
          const flow = find(body.flowId);
          if (flow.summary.family !== entryFamily(kind)) fail(409, 'FAMILY_MISMATCH');
          if (!flow.versions.some((v) => v.status === 'PUBLISHED')) fail(409, 'NOT_PUBLISHED');
        }
        entry.flowId = body.flowId;
        entry.revision += 1;
        return entry;
      }),
    runSummary: (flowId, query) =>
      delay(() => {
        find(flowId);
        const { days, since, items } = runsOf(flowId, query);
        return summarizeRuns(items, { days, since, versionId: query.versionId ?? null });
      }),
    runs: (flowId, query) =>
      delay(() => {
        find(flowId);
        const matching = runsOf(flowId, query).items.filter((run) =>
          query.outcome === 'IN_PROGRESS'
            ? run.outcome === null
            : !query.outcome || run.outcome === query.outcome,
        );
        const start = query.cursor ? Number(query.cursor) : 0;
        const page = matching.slice(start, start + 25);
        return {
          items: page.map(({ trace: _t, traceDropped: _d, valuesHidden: _v, ...item }) => item),
          nextCursor: start + 25 < matching.length ? String(start + 25) : null,
        };
      }),
    run: (flowId, runId) =>
      delay(() => {
        find(flowId);
        const run = runs.find((item) => item.id === runId) ?? fail(404, 'NOT_FOUND');
        if (canEdit) return run;
        return {
          ...run,
          trace: run.trace.map(({ value: _value, ...entry }) => entry),
          valuesHidden: run.trace.some((entry) => entry.value !== undefined),
        };
      }),
    prompts: createFakePromptApi(canEdit),
    automation,
    dataTables,
    businessHours: () => delay(() => ({ canEdit, schedules })),
    saveBusinessHours: (scheduleId, body) =>
      delay(() => {
        requireEdit();
        const schedule = schedules.find((s) => s.id === scheduleId) ?? fail(404, 'NOT_FOUND');
        if (body.expectedUpdatedAt && body.expectedUpdatedAt !== schedule.updatedAt)
          fail(409, 'REVISION_CONFLICT');
        if (body.status === 'DRAFT' && schedule.usedBy.length) fail(409, 'VALIDATION_FAILED');
        Object.assign(schedule, {
          name: body.name ?? schedule.name,
          timezone: body.timezone,
          weekly: body.weekly,
          status: body.status,
          updatedAt: now(),
        });
        return { id: schedule.id, status: schedule.status, updatedAt: schedule.updatedAt };
      }),
  };
}

/**
 * The harness has no API: answer the shell's navigation request so the page renders inside the real shell
 * (rail, submenu with the Flows pages and tokens). e2e mode only.
 */
let navigationInstalled = false;
const harnessApis = new Map<boolean, FlowApi>();

/** one in-memory API per role for the page's life, so a re-render keeps what the reviewer changed */
export function harnessFlowApi(canEdit: boolean): FlowApi {
  if (!harnessApis.has(canEdit)) harnessApis.set(canEdit, createFakeFlowApi({ canEdit }));
  return harnessApis.get(canEdit)!;
}

export function installFlowsHarnessNavigation() {
  if (navigationInstalled) return;
  navigationInstalled = true;
  const original = window.fetch.bind(window);
  const pages = [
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
    {
      id: 'automation',
      labelKey: 'navigation.pages.flows.automation',
      path: '/?view=flows&section=automation',
    },
  ];
  // `shell=v3`: the management center, with its menu search
  const shellV3 = new URL(window.location.href).searchParams.get('shell') === 'v3';
  const areas = [
    {
      id: 'journeys',
      labelKey: 'navigation.areas.journeys',
      sections: [
        { id: 'work', labelKey: 'navigation.sections.work', items: [{ appId: 'flows', pages }] },
      ],
    },
  ];
  const navigation = {
    groups: [{ id: 'automation', labelKey: 'navigation.groups.automation' }],
    apps: [
      {
        id: 'flows',
        groupId: 'automation',
        labelKey: 'navigation.apps.flows',
        hostApp: 'console',
        path: '/?view=flows',
      },
    ],
    areas,
    ...(shellV3 ? { managementAreas: areas } : {}),
    pins: { appIds: ['flows'], source: 'SYSTEM', revision: 0 },
    limits: { maxPins: 15 },
    features: { shellV2: true, ...(shellV3 ? { shellV3: true } : {}) },
  };
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url, window.location.origin).pathname === '/api/v1/me/navigation')
      return Promise.resolve(
        new Response(JSON.stringify(navigation), {
          headers: { 'content-type': 'application/json' },
        }),
      );
    return original(input, init);
  };
}
