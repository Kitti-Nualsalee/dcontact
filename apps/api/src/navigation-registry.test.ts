import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { resolveConfigHistory } from './config-history-config.js';
import { resolveInboundBlocks } from './inbound-blocks-config.js';
import { resolveCrmUrl } from './crm-url-config.js';
import { resolveRolesPage } from './roles-page-config.js';
import { resolveDispositions } from './dispositions-config.js';
import test from 'node:test';
import {
  MAX_PINS,
  NAVIGATION_APPS,
  NAVIGATION_AREAS,
  NAVIGATION_GROUPS,
  effectivePins,
  navigationApps,
  withConfigHistoryApp,
  withCrmUrlApp,
  withDispositionsApp,
  withInboundBlocksApp,
  withRolesApp,
  pinValidationError,
  tenantAvailableApps,
  visibleApps,
  visibleAreas,
  WORKSPACE_RAIL,
  WORKSPACE_RAIL_ITEMS,
  managementAreas,
  MANAGEMENT_AREAS,
  workspaceRail,
} from './navigation-registry.js';

const ids = (apps: { id: string }[]) => apps.map((app) => app.id);
const FULL = { module_journey: true, module_contact_governance: true };

test('registry: ids are unique, groups are in the agreed set, paths have no PII placeholder and are internal paths', () => {
  assert.equal(new Set(ids([...NAVIGATION_APPS])).size, NAVIGATION_APPS.length);
  for (const app of NAVIGATION_APPS) {
    assert.ok(NAVIGATION_GROUPS.includes(app.group), app.id);
    assert.ok(NAVIGATION_AREAS.includes(app.area), app.id);
    assert.match(app.section, /^[a-z][a-z0-9-]{1,31}$/, app.id);
    assert.match(app.id, /^[a-z][a-z0-9-]{1,47}$/);
    assert.match(app.path, /^\/(?!\/)/);
    assert.ok(app.roles.length > 0, app.id);
  }
});

test('different roles see different items', () => {
  assert.deepEqual(ids(visibleApps({ roles: ['agent'], entitlements: FULL })), [
    'home',
    'agent-workspace',
    'agent-history',
    'team-cases',
  ]);
  assert.deepEqual(ids(visibleApps({ roles: ['supervisor', 'agent'], entitlements: FULL })), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'journeys',
    'contact-governance',
    'agent-history',
    'team-history',
    'team-cases',
    'voice-routing',
    'customers',
    'core-settings',
  ]);
  assert.deepEqual(ids(visibleApps({ roles: ['compliance'], entitlements: FULL })), [
    'home',
    'contact-governance',
  ]);
  assert.deepEqual(ids(visibleApps({ roles: ['journey-ingress'], entitlements: FULL })), []);
});

test('different plans see different items — the key must be exactly true (fail-closed)', () => {
  const admin = ['admin'];
  assert.deepEqual(ids(visibleApps({ roles: admin, entitlements: { module_journey: true } })), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'journeys',
    'team-history',
    'voice-routing',
    'tenant-people',
    'customers',
    'customer-overview',
    'customer-rules',
    'customer-activity',
    'customer-tags',
    'customer-import',
    'customer-access',
    'core-settings',
  ]);
  assert.deepEqual(ids(visibleApps({ roles: admin, entitlements: {} })), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'team-history',
    'voice-routing',
    'tenant-people',
    'customers',
    'customer-overview',
    'customer-rules',
    'customer-activity',
    'customer-tags',
    'customer-import',
    'customer-access',
    'core-settings',
  ]);
  assert.deepEqual(
    ids(
      visibleApps({
        roles: admin,
        entitlements: { module_journey: 1, module_contact_governance: 'yes' },
      }),
    ),
    [
      'home',
      'agent-workspace',
      'supervisor-workspace',
      'team-history',
      'voice-routing',
      'tenant-people',
      'customers',
      'customer-overview',
      'customer-rules',
      'customer-activity',
      'customer-tags',
      'customer-import',
      'customer-access',
      'core-settings',
    ],
  );
});

test('a tenant with no plan binding (null) uses the role alone', () => {
  assert.deepEqual(ids(visibleApps({ roles: ['admin'], entitlements: null })), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'journeys',
    'contact-governance',
    'dphone-embedding',
    'team-history',
    'voice-routing',
    'tenant-people',
    'customers',
    'customer-overview',
    'customer-rules',
    'customer-activity',
    'customer-tags',
    'customer-import',
    'customer-access',
    'core-settings',
  ]);
});

test('E1.11: dphone embedding is visible only to ADMIN/SUPERVISOR of a plan that has module_api_cti', () => {
  const cti = { module_api_cti: true };
  assert.deepEqual(ids(visibleApps({ roles: ['admin'], entitlements: cti })), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'dphone-embedding',
    'team-history',
    'voice-routing',
    'tenant-people',
    'customers',
    'customer-overview',
    'customer-rules',
    'customer-activity',
    'customer-tags',
    'customer-import',
    'customer-access',
    'core-settings',
  ]);
  assert.equal(
    ids(visibleApps({ roles: ['agent'], entitlements: cti })).includes('dphone-embedding'),
    false,
  );
  assert.equal(
    ids(visibleApps({ roles: ['admin'], entitlements: FULL })).includes('dphone-embedding'),
    false,
  );
});

test("the tenant's starter set depends on the entitlement, not the admin's role", () => {
  assert.deepEqual(ids(tenantAvailableApps({ module_contact_governance: true })), [
    'home',
    'agent-workspace',
    'supervisor-workspace',
    'contact-governance',
    'agent-history',
    'team-history',
    'team-cases',
    'voice-routing',
    'tenant-people',
    'customers',
    'customer-overview',
    'customer-rules',
    'customer-activity',
    'customer-tags',
    'customer-import',
    'customer-access',
    'core-settings',
  ]);
});

test('effective pins: a user overrides the tenant over the system and invisible apps are filtered out', () => {
  const visible = visibleApps({ roles: ['agent'], entitlements: FULL });
  assert.deepEqual(
    effectivePins({
      visible,
      userPins: ['journeys', 'agent-workspace'],
      tenantPins: ['agent-workspace'],
    }),
    { appIds: ['agent-workspace'], source: 'USER' },
  );
  assert.deepEqual(effectivePins({ visible, userPins: [], tenantPins: ['agent-workspace'] }), {
    appIds: [],
    source: 'USER',
  });
  assert.deepEqual(
    effectivePins({
      visible,
      userPins: null,
      tenantPins: ['contact-governance', 'agent-workspace'],
    }),
    { appIds: ['agent-workspace'], source: 'TENANT' },
  );
  assert.deepEqual(effectivePins({ visible, userPins: null, tenantPins: null }), {
    appIds: ['home', 'agent-workspace', 'agent-history', 'team-cases'],
    source: 'SYSTEM',
  });
});

test('pin validation: over 15 first, then an app that does not exist and one without permission get the same error', () => {
  const allowed = visibleApps({ roles: ['agent'], entitlements: FULL });
  const tooMany = Array.from({ length: MAX_PINS + 1 }, (_, i) => `app-${i}`);
  assert.equal(pinValidationError(tooMany, allowed), 'PIN_LIMIT_EXCEEDED');
  assert.equal(pinValidationError(['journeys'], allowed), 'APP_NOT_AVAILABLE');
  assert.equal(pinValidationError(['no-such-app'], allowed), 'APP_NOT_AVAILABLE');
  assert.equal(pinValidationError(['home', 'agent-workspace'], allowed), null);
  assert.equal(pinValidationError([], allowed), null);
});

test('#651: menu areas are filtered by role/plan; order follows the rail; empty areas are not sent', () => {
  const areaIds = (input: Parameters<typeof visibleApps>[0]) =>
    visibleAreas(visibleApps(input)).map((area) => area.id);
  assert.deepEqual(areaIds({ roles: ['agent'], entitlements: FULL }), [
    'home',
    'workspace',
    'cases',
    'history',
  ]);
  assert.deepEqual(areaIds({ roles: ['admin'], entitlements: null }), [
    'home',
    'workspace',
    'supervisor',
    'journeys',
    'governance',
    'routing',
    'customers',
    'people',
    'integrations',
    'history',
    'settings',
  ]);
  assert.deepEqual(areaIds({ roles: ['compliance'], entitlements: FULL }), ['home', 'governance']);
  assert.deepEqual(areaIds({ roles: ['journey-ingress'], entitlements: FULL }), []);
  // the area order follows NAVIGATION_AREAS, not the row order in the registry
  const reversed = [...NAVIGATION_APPS].reverse();
  assert.deepEqual(
    visibleAreas(reversed).map((area) => area.id),
    NAVIGATION_AREAS.filter((id) => NAVIGATION_APPS.some((app) => app.area === id)),
  );
});

test('#860: the customer menu is in a single area per permission (the CSV import page #909 and the team permission #915 are admin only)', () => {
  const customerArea = (roles: string[]) =>
    visibleAreas(visibleApps({ roles, entitlements: null })).find(
      (area) => area.id === 'customers',
    );
  assert.deepEqual(
    customerArea(['admin'])?.sections.flatMap((section) => section.items.map((item) => item.appId)),
    [
      'customers',
      'customer-overview',
      'customer-rules',
      'customer-activity',
      'customer-tags',
      'customer-import',
      'customer-access',
    ],
  );
  assert.deepEqual(
    customerArea(['supervisor'])?.sections.flatMap((section) =>
      section.items.map((item) => item.appId),
    ),
    ['customers'],
  );
  assert.equal(customerArea(['agent']), undefined);
  assert.equal(customerArea(['compliance']), undefined);
  const people = visibleAreas(visibleApps({ roles: ['admin'], entitlements: null })).find(
    (area) => area.id === 'people',
  );
  assert.deepEqual(
    people?.sections.map((section) => section.id),
    ['accounts'],
  );
});

test('#651: every visible app is in exactly one area and an item references a real appId', () => {
  const visible = visibleApps({ roles: ['admin'], entitlements: null });
  const items = visibleAreas(visible).flatMap((area) =>
    area.sections.flatMap((section) => section.items.map((item) => item.appId)),
  );
  assert.deepEqual([...items].sort(), ids(visible).sort());
  assert.equal(new Set(items).size, items.length);
});

test('#651: several apps in the same area/sub-group follow the registry order and sub-groups split by section', () => {
  const base = NAVIGATION_APPS[0]!;
  const fake = [
    { ...base, id: 'a-one', area: 'routing', section: 'setup' },
    { ...base, id: 'a-two', area: 'routing', section: 'rules' },
    { ...base, id: 'a-three', area: 'routing', section: 'setup' },
  ] as const;
  assert.deepEqual(visibleAreas(fake), [
    {
      id: 'routing',
      sections: [
        { id: 'setup', items: [{ appId: 'a-one' }, { appId: 'a-three' }] },
        { id: 'rules', items: [{ appId: 'a-two' }] },
      ],
    },
  ]);
});

test('#658: Governance and Voice send sub-pages from the registry while other apps have no pages', () => {
  const visible = visibleApps({ roles: ['compliance'], entitlements: FULL });
  const area = visibleAreas(visible).find((a) => a.id === 'governance');
  assert.equal(area!.id, 'governance');
  const [item] = area!.sections[0]!.items;
  assert.equal(item!.appId, 'contact-governance');
  assert.deepEqual(
    item!.pages!.map((page) => page.id),
    ['overview', 'exceptions', 'policies', 'audit'],
  );
  for (const page of item!.pages!) {
    assert.match(page.id, /^[a-z][a-z-]*$/);
    assert.ok(page.path.startsWith('/?view=governance&section='), page.path);
    assert.ok(
      !/(contact|series|policy|version)Id/i.test(page.path),
      'there must be no id in the path',
    );
  }
  // a sub-page is not an app: not in the launcher/pins
  assert.ok(!visible.some((app) => app.id === 'overview' || app.id === 'audit'));
  const everyone = visibleAreas(visibleApps({ roles: ['admin'], entitlements: null }));
  const withoutPages = everyone
    .flatMap((a) => a.sections.flatMap((s) => s.items))
    .filter(
      (i) =>
        !['contact-governance', 'voice-routing', 'tenant-people', 'core-settings'].includes(
          i.appId,
        ),
    );
  assert.ok(withoutPages.every((i) => i.pages === undefined));
  const voice = everyone
    .find((a) => a.id === 'routing')!
    .sections.flatMap((s) => s.items)
    .find((i) => i.appId === 'voice-routing')!;
  assert.deepEqual(
    voice.pages!.map((p) => p.id),
    ['queues', 'skills', 'destinations', 'agent-skills'],
  );
});

test('#967 team recordings are in the Supervisor menu only for deployments that enable it', () => {
  assert.equal(
    navigationApps(false).some((app) => app.id === 'team-recordings'),
    false,
  );
  const enabled = navigationApps(true);
  const enabledIds = enabled.map((app) => app.id);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).includes('team-recordings');
  assert.equal(visibleTo(['supervisor']), true);
  assert.equal(visibleTo(['agent']), false);
  assert.equal(visibleTo(['admin']), false);
  assert.deepEqual(
    enabledIds.slice(enabledIds.indexOf('supervisor-workspace'), enabledIds.indexOf('journeys')),
    ['supervisor-workspace', 'team-recordings'],
  );
});

test('#971 the quality evaluation app is in the menu by role only for deployments that enable it', () => {
  const qmIds = ['team-evaluations', 'my-quality', 'qm-forms'];
  assert.equal(
    navigationApps(true, false).some((app) => qmIds.includes(app.id)),
    false,
  );
  const enabled = navigationApps(false, true);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).filter((id) => qmIds.includes(id));
  assert.deepEqual(visibleTo(['supervisor']), ['team-evaluations']);
  assert.deepEqual(visibleTo(['agent']), ['my-quality']);
  assert.deepEqual(visibleTo(['admin']), ['qm-forms']);
  assert.ok(enabled.filter((app) => qmIds.includes(app.id)).every((app) => app.area === 'qm'));
  // both switches on: the original order of team recordings does not change
  const both = navigationApps(true, true).map((app) => app.id);
  assert.equal(both.indexOf('team-recordings'), both.indexOf('supervisor-workspace') + 1);
});

test('#1073 the WFM apps are in the menu by role (time off also for supervisors) and only when enabled', () => {
  const wfmIds = ['wfm-schedules', 'wfm-time-off', 'wfm-adherence', 'wfm-setup'];
  assert.equal(
    navigationApps(true, true, true, true).some((app) => wfmIds.includes(app.id)),
    false,
  );
  const enabled = navigationApps(false, false, false, false, true);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).filter((id) => wfmIds.includes(id));
  assert.deepEqual(visibleTo(['admin']), wfmIds);
  assert.deepEqual(visibleTo(['supervisor']), ['wfm-time-off', 'wfm-adherence']);
  // plan §3: a planner makes and publishes schedules, the settings stay with admins
  assert.deepEqual(visibleTo(['wfm_planner']), ['wfm-schedules']);
  assert.deepEqual(visibleTo(['agent']), []);
  assert.ok(enabled.filter((app) => wfmIds.includes(app.id)).every((app) => app.area === 'wfm'));
});

test('#1202 the live board needs both WFM switches and is for supervisors, admins and planners', () => {
  const has = (apps: readonly { id: string }[]) => apps.some((app) => app.id === 'wfm-rta');
  assert.equal(has(navigationApps(false, false, false, false, false, false, true)), false);
  assert.equal(has(navigationApps(false, false, false, false, true, false, false)), false);
  const enabled = navigationApps(false, false, false, false, true, false, true);
  assert.equal(has(enabled), true);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).filter((id) => id === 'wfm-rta');
  assert.deepEqual(visibleTo(['admin']), ['wfm-rta']);
  assert.deepEqual(visibleTo(['supervisor']), ['wfm-rta']);
  assert.deepEqual(visibleTo(['wfm_planner']), ['wfm-rta']);
  assert.deepEqual(visibleTo(['agent']), []);
});

test('#1086 preview campaigns are listed only when the deployment turns them on', () => {
  assert.equal(
    navigationApps(true, true, true, true, true).some((app) => app.id === 'outbound-preview'),
    false,
  );
  const enabled = navigationApps(false, false, false, false, false, true);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).filter(
      (id) => id === 'outbound-preview',
    );
  assert.deepEqual(visibleTo(['admin']), ['outbound-preview']);
  assert.deepEqual(visibleTo(['supervisor']), ['outbound-preview']);
  assert.deepEqual(visibleTo(['agent']), []);
  assert.equal(enabled.find((app) => app.id === 'outbound-preview')?.area, 'outbound');
});

test('#1214 business hours are listed only where flows are on, right after voice routing', () => {
  assert.equal(
    navigationApps(true, true, true, true, true, true).some((app) => app.id === 'business-hours'),
    false,
  );
  const enabled = navigationApps(false, false, false, false, false, false, false, false, true);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).filter(
      (id) => id === 'business-hours',
    );
  assert.deepEqual(visibleTo(['admin']), ['business-hours']);
  assert.deepEqual(visibleTo(['supervisor']), ['business-hours']);
  assert.deepEqual(visibleTo(['agent']), []);
  const list = enabled.map((app) => app.id);
  assert.equal(list.indexOf('business-hours'), list.indexOf('voice-routing') + 1);
  const app = enabled.find((candidate) => candidate.id === 'business-hours');
  assert.deepEqual(
    [app?.area, app?.section, app?.hostApp],
    ['routing', 'configuration', 'console'],
  );
});

test('#1095 one Customer channels item appears when either chat flag is on, once, after dphone-embedding', () => {
  const ids = (webchat: boolean, line: boolean) =>
    navigationApps(false, false, webchat, line).map((app) => app.id);
  assert.equal(ids(false, false).includes('customer-channels'), false);
  for (const [webchat, line] of [
    [true, false],
    [false, true],
    [true, true],
  ] as const) {
    const list = ids(webchat, line);
    assert.equal(list.filter((id) => id === 'customer-channels').length, 1);
    assert.equal(list.indexOf('customer-channels'), list.indexOf('dphone-embedding') + 1);
    assert.equal(list.includes('webchat-settings'), false);
    assert.equal(list.includes('line-settings'), false);
  }
});

const ALL_MODULES = {
  module_journey: true,
  module_contact_governance: true,
  module_api_cti: true,
  module_collab: true,
  module_phone: true,
};

test('#1158 workspace rail: at most five buttons, items exist in the registry, every visible app lands once', () => {
  const all = navigationApps(true, true, true, true, true, true);
  const allIds = new Set(ids([...all]));
  for (const appId of Object.values(WORKSPACE_RAIL_ITEMS).flat())
    assert.ok(allIds.has(appId), appId);
  assert.ok(WORKSPACE_RAIL.length <= 5);

  const admin = visibleApps(
    { roles: ['admin', 'supervisor', 'agent', 'phone.use'], entitlements: ALL_MODULES },
    all,
  );
  const rail = workspaceRail(admin);
  assert.deepEqual(
    rail.map((button) => button.id),
    ['work', 'chat', 'phone', 'team', 'more'],
  );
  const placed = rail.flatMap((button) => button.items.map((item) => item.appId));
  assert.equal(new Set(placed).size, placed.length, 'no app is placed twice');
  assert.deepEqual(
    [...placed].sort(),
    ids(admin)
      .filter((id) => id !== 'home')
      .sort(),
  );
});

test('#1158 workspace rail: an agent sees work only; buttons with nothing visible are not sent', () => {
  const rail = workspaceRail(visibleApps({ roles: ['agent'], entitlements: FULL }));
  assert.deepEqual(rail, [
    {
      id: 'work',
      items: [{ appId: 'agent-workspace' }, { appId: 'agent-history' }, { appId: 'team-cases' }],
    },
  ]);
  assert.deepEqual(workspaceRail([]), []);
});

test("#1187 U7.1 the management center holds Home and the pages under More, in the center's order", () => {
  const all = navigationApps(true, true, true, true, true, true, true, true, true, true);
  const admin = visibleApps(
    { roles: ['admin', 'supervisor', 'agent', 'phone.use'], entitlements: ALL_MODULES },
    all,
  );
  const areas = managementAreas(admin);
  assert.deepEqual(
    areas.map((area) => area.id),
    [
      'home',
      'customers',
      'routing',
      'journeys',
      'people',
      'wfm',
      'qm',
      'integrations',
      'governance',
      'settings',
    ],
  );
  const placed = areas.flatMap((area) =>
    area.sections.flatMap((section) => section.items.map((item) => item.appId)),
  );
  const more = workspaceRail(admin).find((button) => button.id === 'more')!;
  assert.deepEqual(
    [...placed].sort(),
    ['home', ...more.items.map((item) => item.appId)].sort(),
    'a page is either in the Workspace or in the center',
  );
  // an Agent has nothing to manage: no center, so the Workspace offers no link to it
  assert.deepEqual(
    managementAreas(visibleApps({ roles: ['agent'], entitlements: ALL_MODULES }, all)),
    [],
  );
  // a module the plan does not include takes its area with it
  assert.equal(
    managementAreas(
      visibleApps(
        { roles: ['admin'], entitlements: { ...ALL_MODULES, module_journey: false } },
        all.filter((app) => app.id !== 'flows'),
      ),
    ).some((area) => area.id === 'journeys'),
    false,
  );
  // an area added later needs a place in the center's order, unless it is always in the Workspace
  const live = ['workspace', 'internal-chat', 'phone'];
  assert.deepEqual(
    NAVIGATION_AREAS.filter((id) => !live.includes(id) && !MANAGEMENT_AREAS.includes(id)),
    [],
  );
});

test('#1187 U7.1 Console and Workspace name every menu entry the same, in both languages', () => {
  const navigationOf = (app: string, locale: string) =>
    JSON.parse(
      readFileSync(
        join(__dirname, '../..', `${app}/src/i18n/locales/${locale}/common.json`),
        'utf8',
      ),
    ).navigation as unknown;
  for (const locale of ['th', 'en'])
    assert.deepEqual(navigationOf('workspace', locale), navigationOf('console', locale), locale);
});

test('#1222 forecasts need all three WFM switches and are for admins and planners', () => {
  const has = (apps: readonly { id: string }[]) => apps.some((app) => app.id === 'wfm-forecasts');
  assert.equal(has(navigationApps(false, false, false, false, true, false, true)), false);
  assert.equal(has(navigationApps(false, false, false, false, true, false, false, true)), false);
  assert.equal(has(navigationApps(false, false, false, false, false, false, true, true)), false);
  const enabled = navigationApps(false, false, false, false, true, false, true, true);
  assert.equal(has(enabled), true);
  const visibleTo = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, enabled)).filter((id) => id === 'wfm-forecasts');
  assert.deepEqual(visibleTo(['admin']), ['wfm-forecasts']);
  assert.deepEqual(visibleTo(['wfm_planner']), ['wfm-forecasts']);
  assert.deepEqual(visibleTo(['supervisor']), []);
  assert.deepEqual(visibleTo(['agent']), []);
});

test('#1278 intraday needs every WFM switch and is for supervisors, admins and planners', () => {
  const apps = (wfmForecast: boolean, wfmIntraday: boolean) =>
    navigationApps(false, false, false, false, true, false, true, wfmForecast, false, wfmIntraday);
  const visibleTo = (roles: string[], list = apps(true, true)) =>
    ids(visibleApps({ roles, entitlements: FULL }, list)).filter((id) => id === 'wfm-intraday');
  assert.deepEqual(visibleTo(['admin'], apps(true, false)), []);
  assert.deepEqual(visibleTo(['admin'], apps(false, true)), []);
  for (const role of ['admin', 'supervisor', 'wfm_planner'])
    assert.deepEqual(visibleTo([role]), ['wfm-intraday']);
  assert.deepEqual(visibleTo(['agent']), []);
});

test('AM3: the dispositions page follows routing settings only when the deployment has it on', () => {
  const base = navigationApps(false);
  assert.equal(withDispositionsApp(base, false), base);
  const ids = withDispositionsApp(base, true).map((app) => app.id);
  assert.equal(ids[ids.indexOf('voice-routing') + 1], 'dispositions');
  const app = withDispositionsApp(base, true).find((item) => item.id === 'dispositions')!;
  assert.deepEqual(app.roles, ['admin', 'supervisor']);
  assert.equal(app.area, 'routing');
  const withoutRouting = base.filter((item) => item.id !== 'voice-routing');
  assert.equal(withDispositionsApp(withoutRouting, true).at(-1)!.id, 'dispositions');
});

test('AM3: DISPOSITIONS is on or off, never guessed', () => {
  assert.equal(resolveDispositions({}), false);
  assert.equal(resolveDispositions({ DISPOSITIONS: 'off' }), false);
  assert.equal(resolveDispositions({ DISPOSITIONS: 'on' }), true);
  assert.throws(() => resolveDispositions({ DISPOSITIONS: 'yes' }), /DISPOSITIONS/);
});

test('AM6: the configuration history is for admins and compliance, and only when the deployment has it on', () => {
  const base = navigationApps(false);
  assert.equal(withConfigHistoryApp(base, false), base);
  const apps = withConfigHistoryApp(base, true);
  const seen = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, apps)).includes('config-history');
  assert.ok(seen(['admin']) && seen(['compliance']));
  assert.ok(!seen(['supervisor']) && !seen(['agent']));
  assert.equal(resolveConfigHistory({}), false);
  assert.equal(resolveConfigHistory({ CONFIG_HISTORY: 'on' }), true);
  assert.throws(() => resolveConfigHistory({ CONFIG_HISTORY: 'yes' }), /CONFIG_HISTORY/);
});

test('#1323: the roles page follows the accounts and is for admins and compliance', () => {
  const base = navigationApps(false);
  assert.equal(withRolesApp(base, false), base);
  const apps = withRolesApp(base, true);
  const order = apps.map((app) => app.id);
  assert.equal(order[order.indexOf('tenant-people') + 1], 'roles');
  const seen = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, apps)).includes('roles');
  assert.ok(seen(['admin']) && seen(['compliance']));
  assert.ok(!seen(['supervisor']) && !seen(['agent']));
  assert.equal(resolveRolesPage({}), false);
  assert.equal(resolveRolesPage({ ROLES_PAGE: 'on' }), true);
  assert.throws(() => resolveRolesPage({ ROLES_PAGE: 'yes' }), /ROLES_PAGE/);
});

test('#1327: the block list follows the routing pages, for admins and supervisors', () => {
  const base = navigationApps(false);
  assert.equal(withInboundBlocksApp(base, false), base);
  const order = (apps: typeof base) => apps.map((app) => app.id);
  const alone = order(withInboundBlocksApp(base, true));
  assert.equal(alone[alone.indexOf('voice-routing') + 1], 'inbound-blocks');
  const apps = withInboundBlocksApp(withDispositionsApp(base, true), true);
  assert.equal(order(apps)[order(apps).indexOf('dispositions') + 1], 'inbound-blocks');
  const seen = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, apps)).includes('inbound-blocks');
  assert.ok(seen(['admin']) && seen(['supervisor']) && !seen(['agent']));
  assert.equal(resolveInboundBlocks({}), false);
  assert.equal(resolveInboundBlocks({ INBOUND_BLOCKS: 'on' }), true);
  assert.throws(() => resolveInboundBlocks({ INBOUND_BLOCKS: 'yes' }), /INBOUND_BLOCKS/);
});

test('#1340: the CRM URL page follows the embedding settings, for admins only', () => {
  const base = navigationApps(false);
  assert.equal(withCrmUrlApp(base, false), base);
  const apps = withCrmUrlApp(base, true);
  const order = apps.map((app) => app.id);
  assert.equal(order[order.indexOf('dphone-embedding') + 1], 'crm-url');
  const seen = (roles: string[]) =>
    ids(visibleApps({ roles, entitlements: FULL }, apps)).includes('crm-url');
  assert.ok(seen(['admin']) && !seen(['supervisor']) && !seen(['agent']));
  assert.equal(resolveCrmUrl({}), false);
  assert.equal(resolveCrmUrl({ CRM_URL: 'on' }), true);
  assert.throws(() => resolveCrmUrl({ CRM_URL: 'yes' }), /CRM_URL/);
});
