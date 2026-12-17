/**
 * D1.13 (#452): client of the Navigation API (D1.12) for the shell
 *
 * - the app list comes from the server (already filtered by role/plan) — the shell does not hide or guess permissions itself
 * - cross-host-app links use only the registry path + tenant alias (no PII in URLs)
 * - `shellEnabled` (flag `ui.shell.v2`, or `ui.shell.v3` for the single Workspace shell of #1158) is decided **once per page load** — the shell is never switched mid-session
 *   because a remounted Workspace would drop the call and WS (ADR-026); a failed call = the old shell (fail-safe)
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ShellApp, ShellArea, ShellGroup } from './types.js';

export type HostApp = 'console' | 'workspace';

export interface NavigationResponseV1 {
  groups: { id: string; labelKey: string }[];
  apps: { id: string; groupId: string; labelKey: string; hostApp: HostApp; path: string }[];
  /** #651: work areas on the rail + sub-menu — an older API does not send them (the rail goes back to showing the old app pins) */
  areas?: {
    id: string;
    labelKey: string;
    sections: {
      id: string;
      labelKey: string;
      /** #658: `pages` = the app's sub-pages (the former tabs in the page) — not sent = a single item for the app */
      items: { appId: string; pages?: { id: string; labelKey: string; path: string }[] }[];
    }[];
  }[];
  /** #1158 U2: rail buttons of the Workspace shell `ui.shell.v3` — an older API does not send them */
  workspaceRail?: { id: string; labelKey: string; items: { appId: string }[] }[];
  /** #1187 U7.1: the management center's menu under `ui.shell.v3` — an older API does not send it */
  managementAreas?: NonNullable<NavigationResponseV1['areas']>;
  pins: { appIds: string[]; source: 'USER' | 'TENANT' | 'SYSTEM'; revision: number };
  limits: { maxPins: number };
  /** `shellV3` is missing from an older API = off */
  features: { shellV2: boolean; shellV3?: boolean };
}

export type ShellVersion = 'v2' | 'v3';

/** the shell this page load uses — v3 wins when both flags are on; `null` = the old screen */
export function shellVersionOf(
  features: NavigationResponseV1['features'] | undefined,
): ShellVersion | null {
  if (features?.shellV3 === true) return 'v3';
  if (features?.shellV2 === true) return 'v2';
  return null;
}

export interface AppHrefInput {
  hostApp: HostApp;
  path: string;
  /** the app currently shown */
  currentHost: HostApp;
  hostOrigins: Partial<Record<HostApp, string>>;
  /** the organization identifier the app already uses (not personal data) — forwarded only when present */
  tenantAlias?: string;
}

/**
 * a path in the same app = relative; the other app = absolute per the configured origin
 * unknown origin of the other app = `null` (never guess localhost — a link in production would point at the user's machine)
 */
export function buildAppHref(input: AppHrefInput): string | null {
  const base =
    input.hostApp === input.currentHost
      ? (input.hostOrigins[input.hostApp] ?? 'http://current.invalid')
      : input.hostOrigins[input.hostApp];
  if (!base) return null;
  const url = new URL(input.path, base);
  if (input.tenantAlias) url.searchParams.set('tenant', input.tenantAlias);
  return input.hostApp === input.currentHost
    ? `${url.pathname}${url.search}${url.hash}`
    : url.toString();
}

export function toShellModel(
  response: NavigationResponseV1,
  options: {
    currentHost: HostApp;
    hostOrigins: Partial<Record<HostApp, string>>;
    tenantAlias?: string;
    translate: (key: string) => string;
  },
): {
  apps: ShellApp[];
  groups: ShellGroup[];
  areas: ShellArea[];
  rail: ShellArea[];
  management: ShellArea[];
} {
  // an app with an unknown origin (deployment not configured) is dropped from the shell instead of guessing a URL
  const apps = response.apps.flatMap((app) => {
    const href = buildAppHref({
      hostApp: app.hostApp,
      path: app.path,
      currentHost: options.currentHost,
      hostOrigins: options.hostOrigins,
      tenantAlias: options.tenantAlias,
    });
    return href === null
      ? []
      : [
          {
            id: app.id,
            groupId: app.groupId,
            label: options.translate(app.labelKey),
            external: app.hostApp !== options.currentHost,
            ...(app.hostApp !== options.currentHost ? { hostApp: app.hostApp } : {}),
            href,
          },
        ];
  });
  return {
    apps,
    groups: response.groups.map((group) => ({
      id: group.id,
      label: options.translate(group.labelKey),
    })),
    areas: toShellAreas(response.areas ?? [], response.apps, apps, options),
    rail: toShellAreas(railAreas(response), response.apps, apps, options),
    management: toShellAreas(response.managementAreas ?? [], response.apps, apps, options),
  };
}

type NavigationAreaV1 = NonNullable<NavigationResponseV1['areas']>[number];

/**
 * #1158 U2: each rail button becomes an area with a single section (its tier-2 menu);
 * sub-pages are the ones `areas` already sends for the same app
 */
function railAreas(response: NavigationResponseV1): NavigationAreaV1[] {
  const pagesOf = new Map(
    (response.areas ?? []).flatMap((area) =>
      area.sections.flatMap((section) =>
        section.items.flatMap((item) => (item.pages ? [[item.appId, item.pages] as const] : [])),
      ),
    ),
  );
  return (response.workspaceRail ?? []).map((button) => ({
    id: button.id,
    labelKey: button.labelKey,
    sections: [
      {
        id: button.id,
        labelKey: button.labelKey,
        items: button.items.map((item) => {
          const pages = pagesOf.get(item.appId);
          return pages ? { appId: item.appId, pages } : { appId: item.appId };
        }),
      },
    ],
  }));
}

/**
 * #651: areas/sub-menu from the server — items with an unknown origin (not in `apps`) are dropped, then sub-groups or areas left empty go with them
 * (the rail has no button that goes nowhere); the area `href` = the first remaining item
 */
function toShellAreas(
  areas: readonly NavigationAreaV1[],
  responseApps: NavigationResponseV1['apps'],
  apps: readonly ShellApp[],
  options: {
    currentHost: HostApp;
    hostOrigins: Partial<Record<HostApp, string>>;
    tenantAlias?: string;
    translate: (key: string) => string;
  },
): ShellArea[] {
  const { translate } = options;
  const byId = new Map(apps.map((app) => [app.id, app]));
  const hostOf = new Map(responseApps.map((app) => [app.id, app.hostApp]));
  return areas.flatMap((area) => {
    const sections = area.sections.flatMap((section) => {
      const items = section.items.flatMap((item) => {
        const app = byId.get(item.appId);
        const hostApp = hostOf.get(item.appId);
        if (!app || !hostApp) return [];
        // #658: each sub-page is its own item; a page whose href cannot be composed is dropped (like an app with an unknown origin)
        if (item.pages && item.pages.length > 0) {
          return item.pages.flatMap((page) => {
            const href = buildAppHref({
              hostApp,
              path: page.path,
              currentHost: options.currentHost,
              hostOrigins: options.hostOrigins,
              tenantAlias: options.tenantAlias,
            });
            return href === null
              ? []
              : [
                  {
                    id: app.id,
                    pageId: page.id,
                    label: translate(page.labelKey),
                    href,
                    external: app.external,
                    ...(app.external ? { hostApp } : {}),
                  },
                ];
          });
        }
        return [
          {
            id: app.id,
            label: app.label,
            href: app.href,
            external: app.external,
            ...(app.external ? { hostApp } : {}),
          },
        ];
      });
      return items.length > 0
        ? [{ id: section.id, label: translate(section.labelKey), items }]
        : [];
    });
    const first = sections[0]?.items[0];
    return first
      ? [
          {
            id: area.id,
            label: translate(area.labelKey),
            href: first.href,
            external: first.external,
            ...(first.hostApp ? { hostApp: first.hostApp } : {}),
            sections,
          },
        ]
      : [];
  });
}

export interface ShellNavigationOptions {
  apiBaseUrl: string;
  accessToken: () => string | undefined;
  currentHost: HostApp;
  /** unknown origin of the other app = that side's apps are not shown in the shell */
  hostOrigins: Partial<Record<HostApp, string>>;
  tenantAlias?: string;
  translate: (key: string) => string;
  /** called when saving pins fails (the screen has already reverted to the previous value) */
  onPinError?: (error: unknown) => void;
  fetch?: typeof fetch;
}

export type ShellNavigationState =
  | { status: 'loading' }
  | { status: 'legacy'; apps?: ShellApp[] }
  | {
      status: 'ready';
      apps: ShellApp[];
      groups: ShellGroup[];
      /** #651: work areas on the rail; empty = an older API → the rail uses the old app pins */
      areas: ShellArea[];
      /** #1158 U2: which shell this page load uses — fixed for the whole load like the decision itself */
      version: ShellVersion;
      /** #1158 U2: rail buttons of the v3 Workspace shell (one section each = the tier-2 menu); empty on v2 */
      rail: ShellArea[];
      /** #1187 U7.1: the management center's areas; empty on v2 and with an older API */
      management: ShellArea[];
      pinnedIds: string[];
      maxPins: number;
      togglePin: (appId: string) => void;
    };

export function useShellNavigation(options: ShellNavigationOptions): ShellNavigationState {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [response, setResponse] = useState<NavigationResponseV1 | null>(null);
  // ref is the real latest value (including optimistic) — written only through update(), never during render
  // because a render that comes before the update commits may write a stale value over it, and the next press computes from the stale value
  const responseRef = useRef<NavigationResponseV1 | null>(null);
  const update = useCallback(
    (next: (current: NavigationResponseV1 | null) => NavigationResponseV1 | null) => {
      responseRef.current = next(responseRef.current);
      setResponse(responseRef.current);
    },
    [],
  );
  const [decision, setDecision] = useState<'pending' | ShellVersion | 'legacy'>('pending');

  const request = useCallback(async (path: string, init?: RequestInit) => {
    const { apiBaseUrl, accessToken, fetch: fetcher = fetch } = optionsRef.current;
    const token = accessToken();
    return fetcher(`${apiBaseUrl.replace(/\/+$/, '')}/api/v1/${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
      },
    });
  }, []);

  const load = useCallback(async () => {
    const reply = await request('me/navigation');
    if (!reply.ok) throw new Error(`navigation ${reply.status}`);
    const body = (await reply.json()) as NavigationResponseV1;
    update(() => body);
    return body;
  }, [request]);

  useEffect(() => {
    let active = true;
    load()
      .then(
        (body) =>
          active &&
          setDecision((d) => (d === 'pending' ? (shellVersionOf(body.features) ?? 'legacy') : d)),
      )
      .catch(() => active && setDecision((d) => (d === 'pending' ? 'legacy' : d)));
    return () => {
      active = false;
    };
  }, [load]);

  // the pins last confirmed by the server — every PUT uses this revision and requests are sent one at a time (no self-collision)
  const confirmed = useRef<{ appIds: string[]; revision: number } | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (response && confirmed.current === null) confirmed.current = response.pins;
  }, [response]);

  const reload = useCallback(async () => {
    const body = await load();
    confirmed.current = body.pins;
  }, [load]);

  // send the request outside the setState updater — StrictMode calls the updater twice, which would fire a duplicate PUT
  const togglePin = useCallback(
    (appId: string) => {
      const current = responseRef.current;
      if (!current) return;
      const pinned = current.pins.appIds.includes(appId);
      const appIds = pinned
        ? current.pins.appIds.filter((id) => id !== appId)
        : [...current.pins.appIds, appId];
      update(() => ({ ...current, pins: { ...current.pins, appIds } }));

      queue.current = queue.current.then(async () => {
        const base = confirmed.current ?? current.pins;
        const desired = responseRef.current?.pins.appIds ?? appIds;
        // the previous request already saved the same set (pressed repeatedly) — no need to send again
        if (
          desired.length === base.appIds.length &&
          desired.every((id, i) => id === base.appIds[i])
        )
          return;
        try {
          const reply = await request('me/navigation/pins', {
            method: 'PUT',
            body: JSON.stringify({ appIds: desired, expectedRevision: base.revision }),
          });
          if (reply.ok) {
            const saved = (await reply.json()) as { appIds: string[]; revision: number };
            confirmed.current = saved;
            // keep the order the user currently sees (more presses may have happened while waiting) but take the revision from the server
            update((latest) =>
              latest
                ? { ...latest, pins: { ...latest.pins, revision: saved.revision, source: 'USER' } }
                : latest,
            );
            return;
          }
          // a real revision conflict (another tab/machine already edited) → use the latest value from the server
          if (reply.status === 409) await reload();
          else {
            const fallback = confirmed.current ?? base;
            update((latest) =>
              latest ? { ...latest, pins: { ...latest.pins, appIds: fallback.appIds } } : latest,
            );
          }
          optionsRef.current.onPinError?.(new Error(`pins ${reply.status}`));
        } catch (error) {
          const fallback = confirmed.current ?? base;
          update((latest) =>
            latest ? { ...latest, pins: { ...latest.pins, appIds: fallback.appIds } } : latest,
          );
          optionsRef.current.onPinError?.(error);
        }
      });
    },
    [reload, request, update],
  );

  if (decision === 'pending') return { status: 'loading' };
  // #684: with the shell off, the Home can still use the list the server already filtered by permission; a failed load does not guess the list
  if (decision === 'legacy' || !response) {
    return {
      status: 'legacy',
      ...(response ? { apps: toShellModel(response, options).apps } : {}),
    };
  }
  const { apps, groups, areas, rail, management } = toShellModel(response, options);
  const visible = new Set(apps.map((app) => app.id));
  return {
    status: 'ready',
    apps,
    groups,
    areas,
    version: decision,
    rail: decision === 'v3' ? rail : [],
    management: decision === 'v3' ? management : [],
    pinnedIds: response.pins.appIds.filter((id) => visible.has(id)),
    maxPins: response.limits.maxPins,
    togglePin,
  };
}
