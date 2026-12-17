/** mock data from the real registry — the server filters role/plan before sending to the browser */
import { createRequire } from 'node:module';
import type { EffectiveEntitlements } from '../../../api/src/navigation-registry.js';
const { NAVIGATION_GROUPS, managementAreas, visibleApps, visibleAreas, workspaceRail } =
  createRequire(import.meta.url)(
    '../../../api/src/navigation-registry.ts',
  ) as typeof import('../../../api/src/navigation-registry.js');

const areaReply = (area: ReturnType<typeof visibleAreas>[number]) => ({
  ...area,
  labelKey: `navigation.areas.${area.id}`,
  sections: area.sections.map((section) => ({
    ...section,
    labelKey: `navigation.sections.${section.id}`,
  })),
});

export function homeNavigation(
  roles = ['admin'],
  shellV2 = true,
  entitlements: EffectiveEntitlements = null,
  shellV3 = false,
) {
  const apps = visibleApps({ roles, entitlements });
  return {
    groups: NAVIGATION_GROUPS.filter((id) => apps.some((app) => app.group === id)).map((id) => ({
      id,
      labelKey: `navigation.groups.${id}`,
    })),
    apps: apps.map(({ id, group, labelKey, hostApp, path }) => ({
      id,
      groupId: group,
      labelKey,
      hostApp,
      path,
    })),
    areas: visibleAreas(apps).map(areaReply),
    managementAreas: managementAreas(apps).map(areaReply),
    workspaceRail: workspaceRail(apps).map((button) => ({
      ...button,
      labelKey: `navigation.rail.${button.id}`,
    })),
    pins: { appIds: apps.map((app) => app.id), source: 'SYSTEM', revision: 0 },
    limits: { maxPins: 15 },
    features: { shellV2, shellV3 },
  };
}
