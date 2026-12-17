import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { before } from 'node:test';
import {
  ADD_ON_ROLES,
  BASE_ROLES,
  CAPABILITY_AREAS,
  OUTSIDE_THE_TABLE,
  TOKEN_ROLES,
  controllerRoutes,
  placeRoute,
  closedRoutes,
  roleCapabilities,
  rolesOf,
  type ApiRoute,
} from './role-capabilities.js';

type ControllerClass = Parameters<typeof controllerRoutes>[0];
const controllers: ControllerClass[] = [];
let routes: ApiRoute[] = [];

/** every controller class of this folder; `main.ts` starts the server, so its one controller is named by hand */
before(async () => {
  const found = new Set<string>();
  // a controller in a folder would be missed below
  for (const file of readdirSync(__dirname, { recursive: true, encoding: 'utf8' }))
    if (file.includes('/') && file.endsWith('.ts'))
      assert.doesNotMatch(readFileSync(join(__dirname, file), 'utf8'), /^@Controller\(/m, file);
  for (const file of readdirSync(__dirname)) {
    if (!/^[\w-]+\.ts$/.test(file) || /\.(test|integration|boundary)\.ts$/.test(file)) continue;
    const declared = [
      ...readFileSync(join(__dirname, file), 'utf8').matchAll(
        /^@Controller\([^)]*\)[\s\S]*?^(?:export )?class (\w+)/gm,
      ),
    ].map((match) => match[1]!);
    if (!declared.length) continue;
    if (file === 'main.ts') {
      assert.deepEqual(declared, ['WorkspaceSessionController']);
      continue;
    }
    const module = (await import(join(__dirname, file))) as Record<string, ControllerClass>;
    for (const name of declared) {
      assert.ok(module[name], `${file} must export ${name}`);
      controllers.push(module[name]);
      found.add(name);
    }
  }
  assert.ok(found.size > 60);
  routes = controllers.flatMap(controllerRoutes);
});

test('every route is in exactly one place, and every place has a route', () => {
  const missing = routes
    .filter((route) => placeRoute(route) === undefined)
    .map(({ controller, method }) => `${controller}.${method}`);
  assert.deepEqual(missing, []);

  const names = new Set(routes.flatMap((r) => [r.controller, `${r.controller}.${r.method}`]));
  names.add('WorkspaceSessionController');
  const selectors = CAPABILITY_AREAS.flatMap((area) => Object.values(area.routes).flat());
  for (const selector of [...selectors, ...Object.keys(OUTSIDE_THE_TABLE)])
    assert.ok(names.has(selector.replace(/:(read|write)$/, '')), `${selector} does not exist`);
  for (const selector of selectors.filter((item) => item.includes(':'))) {
    const [controller, verb] = selector.split(':');
    assert.ok(
      routes.some((route) => route.controller === controller && route.write === (verb === 'write')),
      `${selector} matches no route`,
    );
  }
  // where a controller serves several areas a new route must be placed by name, not by a fallback
  const areas = new Map<string, Set<string>>();
  for (const area of CAPABILITY_AREAS)
    for (const selector of Object.values(area.routes).flat()) {
      const controller = selector.split(/[.:]/)[0]!;
      areas.set(controller, (areas.get(controller) ?? new Set()).add(area.id));
    }
  assert.deepEqual(
    selectors.filter((item) => !item.includes('.') && areas.get(item.split(':')[0]!)!.size > 1),
    [],
  );
});

test('one cell means one thing: every route of an area and level lets the same roles pass', () => {
  const seen = new Map<string, { roles: string; route: string }>();
  const wrong: string[] = [];
  for (const route of routes) {
    const placement = placeRoute(route);
    if (!placement || placement === 'outside') continue;
    const cell = `${placement.area.id}.${placement.level}`;
    const roles = rolesOf(route, placement.area.by).join(',');
    const name = `${route.controller}.${route.method}`;
    assert.notEqual(roles, '', `${name}: nobody of the table passes`);
    const first = seen.get(cell);
    if (first && first.roles !== roles)
      wrong.push(`${cell}: ${name} (${roles}) differs from ${first.route} (${first.roles})`);
    else if (!first) seen.set(cell, { roles, route: name });
  }
  assert.deepEqual(wrong, []);
});

test('the table says what the decorators say', () => {
  const table = new Map(roleCapabilities(controllers).map((row) => [row.id, row.roles]));
  assert.deepEqual(table.get('dispositions'), {
    admin: { level: 'manage', scope: 'tenant' },
    supervisor: { level: 'view', scope: 'tenant' },
  });
  assert.deepEqual(Object.keys(table.get('agentWork')!), ['agent']);
  assert.deepEqual(table.get('live'), {
    admin: { level: 'manage', scope: 'tenant' },
    supervisor: { level: 'manage', scope: 'team' },
  });
  // an employee has it through a composite role, an Agent does not
  assert.deepEqual(Object.keys(table.get('phone')!).sort(), ['employee', 'phone.use']);
  assert.deepEqual(table.get('scheduling')!.wfm_planner, { level: 'manage', scope: 'tenant' });
  assert.deepEqual(Object.keys(table.get('journeyRecovery')!), ['admin', 'compliance']);
  assert.deepEqual(table.get('queueList')!.agent, { level: 'view', scope: 'tenant' });
  // a feature that is off has no row
  assert.deepEqual(roleCapabilities([]), []);
});

test('a route that a switch closes for everyone is not in the table', () => {
  const ids = (qmHumanEvaluation: boolean, supervisorPlayback: boolean) =>
    roleCapabilities(controllers, closedRoutes({ qmHumanEvaluation, supervisorPlayback })).map(
      ({ id }) => id,
    );
  const off = ids(false, false);
  for (const id of ['evaluation', 'ownQuality', 'qualityForms', 'teamRecordings'])
    assert.ok(!off.includes(id), id);
  // without the newer player an Admin listens through the older route
  assert.ok(off.includes('recordings'));
  const on = ids(true, true);
  assert.ok(on.includes('evaluation') && on.includes('teamRecordings'));
  assert.ok(!on.includes('recordings'));
});

test('the composites are those of both realm files', () => {
  for (const file of ['dev', 'uat']) {
    const realm = JSON.parse(
      readFileSync(join(__dirname, `../../../infra/keycloak/realm-dcontact.${file}.json`), 'utf8'),
    ) as { roles: { realm: { name: string; composites?: { realm?: string[] } }[] } };
    const expand = (name: string): string[] => {
      const role = realm.roles.realm.find((item) => item.name === name);
      return [name, ...(role?.composites?.realm ?? []).flatMap(expand)];
    };
    for (const role of [...BASE_ROLES, ...ADD_ON_ROLES])
      assert.deepEqual([...TOKEN_ROLES[role]], expand(role), `${file}: ${role}`);
  }
});

test('the Console has a label in both languages for everything the table can hold', () => {
  for (const language of ['th', 'en']) {
    const catalog = JSON.parse(
      readFileSync(
        join(__dirname, '../../console', `src/i18n/locales/${language}/roles.json`),
        'utf8',
      ),
    ) as Record<string, Record<string, string>>;
    for (const { id, group } of CAPABILITY_AREAS) {
      assert.ok(catalog.capabilities![id], `${language}: ${id}`);
      assert.ok(catalog.details![id], `${language}: ${id}`);
      assert.ok(catalog.groups![group], `${language}: ${group}`);
    }
    for (const role of [...BASE_ROLES, ...ADD_ON_ROLES])
      assert.ok(catalog.roles![role.replaceAll('.', '_')], `${language}: ${role}`);
  }
});
