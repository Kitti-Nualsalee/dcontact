import { useLiveChat } from '../internal-chat/live-chat.js';
/**
 * D1.13 (#452): the new Workspace shell behind the tenant-level flag `ui.shell.v2` — no SubNav (D1.2)
 * #651: the rail shows work areas from the Navigation API (`areas`) — Workspace has no submenus yet
 * #1112: `#phone` shows Phone like `#chat` shows chat; the live work underneath stays mounted
 *
 * The shell must be decided **before** WorkspaceApp mounts and never change for the rest of the page load, because a remount would cut
 * the softphone/WS of a call in progress (ADR-026) — so while waiting for the answer it shows a screen-preparing state instead of rendering early
 * the tokens load dynamically only when the shell is on (they carry global html/body rules) — flag off = exactly the old page
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { WorkspaceChatCallSlot } from './workspace-chat-call-slot.js';
import { WorkspaceShellSlot, type WorkspaceWorkPage } from './workspace-shell-slots.js';
import { LazySurface } from './lazy-surface.js';
import { useNewBuild } from './app-version.js';
import {
  SHIFT_PAGES,
  shiftAreaOf,
  opensInShell,
  type ShiftPageId,
  type ShiftViewer,
} from '../shift-pages/shift-pages.js';
import { PhoneIncomingNotice } from '../phone/phone-incoming-notice.js';
import { useFormatters, useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  LiveCallStrip,
  ShellFrame,
  SubNav,
  ToastRegion,
  focusPage,
  TopBarLinks,
  menuSearchItems,
  toastQueue,
  useShellNavigation,
  type HostApp,
  type ShellAreaItem,
  type ShellAreaSection,
  type ShellUser,
} from '@d-contact/ui-react';
import { useShellTokens } from './tokens.js';
import { wasSessionExtended } from '../session-expiry.js';
import {
  isWorkspaceViewSwitch,
  navigateWorkspace,
  navigateWorkspaceRoute,
  parseWorkspaceRoute,
  useWorkspaceLocation,
  workspaceRouteUrl,
  type WorkspaceRoute,
} from '../workspace-location.js';

const panelOf = () => parseWorkspaceRoute(new URL(window.location.href)).panel;

/** #1158 U2: the rail button of a place in the Workspace */
function railOf(route: WorkspaceRoute): 'work' | 'chat' | 'phone' | 'team' {
  if (route.panel) return route.panel;
  return route.view === 'supervisor' ? 'team' : 'work';
}

const MORE_ROUTE = '#/more';

type MenuItem = ShellAreaItem & { count?: number; countLabel?: string };
const MENU_STORAGE = 'dcontact.workspace.menu';

type MenuPreference = 'collapsed' | 'open' | null;

function storedMenuPreference(): MenuPreference {
  try {
    const stored = window.localStorage.getItem(MENU_STORAGE);
    return stored === 'collapsed' || stored === 'open' ? stored : null;
  } catch {
    return null;
  }
}

/**
 * #1158 U2: at 1440 and below the menu folds by itself while work is open, until the user chooses —
 * with the menu open, the call bar of the middle column wraps line by line at 1440
 */
const NARROW = '(max-width: 1440px)';

function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const media = window.matchMedia(NARROW);
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return narrow;
}

/** `phone` (#1164): Phone is the whole Workspace of a Phone-only employee */
export type WorkspaceShellApp =
  'agent-workspace' | 'supervisor-workspace' | 'internal-chat' | 'phone';

export function hostOrigins(): Partial<Record<HostApp, string>> {
  const env = import.meta.env as Record<string, string | undefined>;
  return {
    // production must set VITE_CONSOLE_URL — unset = that app is not shown in the shell (do not guess localhost)
    console: env.VITE_CONSOLE_URL ?? (import.meta.env.DEV ? 'http://localhost:5174' : undefined),
    workspace: env.VITE_WORKSPACE_URL ?? window.location.origin,
  };
}

// #1184 U4.1: the pages of the menu load their code when they are first opened
const loadInternalChat = () =>
  import('../internal-chat/internal-chat.js').then((module) => ({ default: module.InternalChat }));
const loadPhone = () => import('../phone/phone.js').then((module) => ({ default: module.Phone }));

/** #1187 U7.3: the sign-in is about to end */
export interface SessionEndingNotice {
  endsAt: number;
  /** signs in again in a popup and gives the new end; absent when the identity provider cannot extend a session */
  renew?: () => Promise<SessionRenewal>;
}

export type SessionRenewal =
  | { status: 'renewed'; endsAt: number }
  | { status: 'unchanged' | 'failed' | 'incomplete' | 'otherUser' };

export interface WorkspaceShellProps {
  apiBaseUrl: string;
  accessToken: () => string | undefined;
  tenantAlias?: string;
  appId: WorkspaceShellApp;
  /** #588: user menu on the top bar (name, organization, role and sign out) */
  account?: { user: ShellUser; onSignOut: () => Promise<void> };
  /** #588: a call or wrap-up is pending → ask for confirmation before signing out */
  workInHand?: boolean;
  /** #1184 U4: the signed-in person the shift's pages are for; without it they open in the management tab */
  viewer?: ShiftViewer;
  /** #1187 U7.3: set during the last minutes of the sign-in */
  sessionEnding?: SessionEndingNotice;
  children: ReactNode;
}

export function WorkspaceShell({
  apiBaseUrl,
  accessToken,
  tenantAlias,
  appId,
  account,
  workInHand = false,
  viewer,
  sessionEnding,
  children,
}: WorkspaceShellProps) {
  const { t } = useTranslation();
  const { t: workspaceText } = useTranslation('workspace');
  const formatters = useFormatters();
  const [acknowledgedEnd, setAcknowledgedEnd] = useState<number>();
  const [renewing, setRenewing] = useState(false);
  const onSessionAction = async ({ endsAt, renew }: SessionEndingNotice) => {
    if (!renew) {
      setAcknowledgedEnd(endsAt);
      return;
    }
    setRenewing(true);
    const result = await renew();
    setRenewing(false);
    if (result.status === 'otherUser') return;
    toastQueue.add(
      result.status === 'renewed'
        ? {
            title: workspaceText('shellV3.sessionEnding.renewed', {
              time: formatters.time(result.endsAt),
            }),
            tone: 'success',
          }
        : {
            title: workspaceText(`shellV3.sessionEnding.${result.status}`),
            tone: 'attention',
          },
      { timeout: 8000 },
    );
  };
  const [chatSelected, setChatSelected] = useState(() => panelOf() === 'chat');
  const [chatVisited, setChatVisited] = useState(chatSelected);
  const [phoneSelected, setPhoneSelected] = useState(() => panelOf() === 'phone');
  const [phoneVisited, setPhoneVisited] = useState(phoneSelected || appId === 'phone');
  /** an app with no live work underneath: chat-only or Phone-only */
  const standalone = appId === 'internal-chat' || appId === 'phone';
  useEffect(() => {
    const update = () => {
      const panel = panelOf();
      const selected = panel === 'chat';
      setChatSelected(selected);
      if (selected) setChatVisited(true);
      const phone = panel === 'phone';
      setPhoneSelected(phone);
      if (phone) setPhoneVisited(true);
    };
    window.addEventListener('hashchange', update);
    window.addEventListener('popstate', update);
    return () => {
      window.removeEventListener('hashchange', update);
      window.removeEventListener('popstate', update);
    };
  }, []);
  const [chatCallSlot, setChatCallSlot] = useState<HTMLDivElement | null>(null);
  // #1158 U2 (v3): the rail button whose tier-2 menu is open — "More" only lives here, every other one follows the route
  const route = parseWorkspaceRoute(new URL(useWorkspaceLocation()));
  /** the v3 shell is on; the old screen keeps its focus where it was */
  const routed = useRef(false);
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => setMoreOpen(false), [route.view, route.panel, route.page]);
  // #1187 U7: a page change moves the focus to the new page's heading, also when that page was only hidden
  const shownPage = useRef<string | undefined>(undefined);
  const pageKey = [route.view, route.panel, route.page].join('/');
  useEffect(() => {
    const changed = shownPage.current !== undefined && shownPage.current !== pageKey;
    shownPage.current = pageKey;
    if (changed && routed.current) focusPage();
  }, [pageKey]);
  const [menuPreference, setMenuPreference] = useState<MenuPreference>(storedMenuPreference);
  const narrow = useNarrowScreen();
  const menuCollapsed = menuPreference ? menuPreference === 'collapsed' : narrow && workInHand;
  const [statusSlot, setStatusSlot] = useState<HTMLDivElement | null>(null);
  const [softphoneSlot, setSoftphoneSlot] = useState<HTMLDivElement | null>(null);
  // Esc leaves "More" for the menu of the page in view (it is not a dialog, but keyboard first)
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setMoreOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [moreOpen]);
  // panels opened from the menu's footer (device test) start at the menu's right edge, folded or not
  useEffect(() => {
    const menu = softphoneSlot?.closest('nav');
    if (!menu) return;
    const root = document.documentElement;
    const place = () =>
      root.style.setProperty(
        '--aw-menu-edge',
        `${Math.round(menu.getBoundingClientRect().right)}px`,
      );
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--aw-menu-edge');
    };
  }, [softphoneSlot]);
  const [workPages, setWorkPages] = useState<readonly WorkspaceWorkPage[]>([]);
  // #1164: a Phone-only employee has no chat, whatever the route says
  const showChat = appId !== 'phone' && (chatSelected || appId === 'internal-chat');
  const showPhone = (phoneSelected || appId === 'phone') && !showChat;
  const { locale, setLocale } = useLocale();
  const translate = t as unknown as (key: string) => string;
  const nav = useShellNavigation({
    apiBaseUrl,
    accessToken,
    currentHost: 'workspace',
    hostOrigins: hostOrigins(),
    tenantAlias,
    translate,
    onPinError: () =>
      toastQueue.add(
        { title: translate('shell.pinSaveFailed'), tone: 'attention' },
        { timeout: 6000 },
      ),
  });
  // #1184 U4: a page of the shift (`#/work/agent-history`) shows over the live work, only when the menu offers it
  const inShell = (id: string): id is ShiftPageId =>
    Boolean(viewer) &&
    opensInShell(id, viewer?.roles ?? []) &&
    nav.status === 'ready' &&
    nav.apps.some((app) => app.id === id);
  const shiftPage: ShiftPageId | undefined =
    nav.status === 'ready' &&
    nav.version === 'v3' &&
    !standalone &&
    !showChat &&
    !showPhone &&
    route.page !== undefined &&
    inShell(route.page) &&
    // #1185 U5: an Agent page under `#/work`, a Supervisor page under `#/team` (over the live team view)
    (shiftAreaOf(route.page) === 'team') === (route.view === 'supervisor')
      ? route.page
      : undefined;
  const [shiftVisited, setShiftVisited] = useState<readonly ShiftPageId[]>([]);
  useEffect(() => {
    if (shiftPage)
      setShiftVisited((pages) => (pages.includes(shiftPage) ? pages : [...pages, shiftPage]));
  }, [shiftPage]);
  const away = showChat || showPhone || Boolean(shiftPage);
  /** the page's place in the management tab, as the menu built it (Console host, tenant) */
  const shiftPageHref = (id: ShiftPageId) =>
    nav.status === 'ready'
      ? nav.apps.find((app) => app.id === id && app.external)?.href
      : undefined;
  const chatInRail = nav.status === 'ready' && nav.apps.some((app) => app.id === 'internal-chat');
  const { updates, unread, attachmentsEnabled } = useLiveChat(
    chatInRail || showChat,
    apiBaseUrl,
    accessToken,
  );
  const navigationAreas = nav.status === 'ready' ? nav.areas : undefined;
  const areas =
    unread > 0
      ? navigationAreas?.map((area) =>
          area.id === 'internal-chat'
            ? {
                ...area,
                badge: {
                  text: unread > 99 ? '99+' : String(unread),
                  label: workspaceText('internalChat.unread', { count: unread }),
                },
              }
            : area,
        )
      : navigationAreas;
  const content = (
    <>
      {/* first in the tab order, so the keyboard reaches Go to Phone at once */}
      <PhoneIncomingNotice
        baseUrl={apiBaseUrl}
        accessToken={accessToken}
        enabled={!showPhone && Boolean(navigationAreas?.some((area) => area.id === 'phone'))}
        onOpen={() => {
          window.location.hash = '#phone';
        }}
      />
      <div
        className={chatInRail ? 'internal-chat-live-work' : undefined}
        hidden={away}
        style={chatInRail ? undefined : { display: away ? 'none' : 'contents' }}
      >
        <WorkspaceChatCallSlot.Provider value={showChat ? chatCallSlot : null}>
          <WorkspaceShellSlot.Provider
            value={{
              v3: nav.status === 'ready' && nav.version === 'v3',
              status: statusSlot,
              softphone: softphoneSlot,
              setWorkPages,
            }}
          >
            {children}
          </WorkspaceShellSlot.Provider>
        </WorkspaceChatCallSlot.Provider>
      </div>
      {(showChat || chatVisited) && (
        <div className="internal-chat-surface" hidden={!showChat}>
          <div className="internal-chat-call-slot" ref={setChatCallSlot} />
          <LazySurface
            load={loadInternalChat}
            workInHand={workInHand}
            props={{
              baseUrl: apiBaseUrl,
              accessToken,
              active: showChat,
              liveUpdates: updates,
              attachmentsEnabled,
            }}
          />
        </div>
      )}
      {(viewer ? shiftVisited : []).map((id) => (
        <div key={id} className="aw-shift-surface" hidden={shiftPage !== id}>
          <LazySurface
            load={SHIFT_PAGES[id]}
            workInHand={workInHand}
            managementHref={shiftPageHref(id)}
            props={{
              apiBaseUrl,
              accessToken,
              viewer: viewer as ShiftViewer,
              item: shiftPage === id ? route.item : undefined,
              active: shiftPage === id,
              hasPage: inShell,
            }}
          />
        </div>
      ))}
      {(showPhone || phoneVisited) && (
        <div className="phone-surface" hidden={!showPhone}>
          <LazySurface
            load={loadPhone}
            workInHand={workInHand}
            props={{ baseUrl: apiBaseUrl, accessToken, active: showPhone }}
          />
        </div>
      )}
    </>
  );
  routed.current = nav.status === 'ready' && nav.version === 'v3';
  const tokensReady = useShellTokens(nav.status === 'ready');
  const newBuild = useNewBuild(nav.status === 'ready' && nav.version === 'v3');
  // #1184 U4.1: fetch the code of every page this menu offers once the browser is idle — a page opened after the
  // next deploy then still opens from this build, instead of asking for files the new build no longer has
  const preloadKey =
    nav.status === 'ready'
      ? nav.apps
          .map((app) => app.id)
          .filter((id) => id === 'internal-chat' || id === 'phone' || inShell(id))
          .join(',')
      : '';
  useEffect(() => {
    if (!preloadKey) return;
    const loaders = preloadKey
      .split(',')
      .map((id) =>
        id === 'internal-chat'
          ? loadInternalChat
          : id === 'phone'
            ? loadPhone
            : SHIFT_PAGES[id as ShiftPageId],
      );
    const preload = () => {
      for (const load of loaders) void load().catch(() => undefined);
    };
    if ('requestIdleCallback' in window) {
      const handle = window.requestIdleCallback(preload, { timeout: 10_000 });
      return () => window.cancelIdleCallback(handle);
    }
    const handle = setTimeout(preload, 3_000);
    return () => clearTimeout(handle);
  }, [preloadKey]);

  const consoleOrigin = hostOrigins().console;
  const consoleAccountHref = consoleOrigin
    ? (() => {
        const url = new URL('/', consoleOrigin);
        if (tenantAlias) url.searchParams.set('tenant', tenantAlias);
        url.searchParams.set('view', 'account');
        return url.href;
      })()
    : undefined;
  // #1158 one tree shape with or without the back link, so opening chat never remounts the live work
  if (nav.status === 'legacy')
    return (
      <>
        {away && !standalone ? <a href="#">{workspaceText('internalChat.back')}</a> : null}
        {content}
      </>
    );
  if (nav.status === 'loading' || !tokensReady) {
    return (
      <main className="auth-page" aria-busy="true">
        <p>{t('shell.loading')}</p>
      </main>
    );
  }
  const onNavigate = (href: string): boolean => {
    const current = new URL(window.location.href);
    const destination = new URL(href, current);
    if (
      destination.origin !== current.origin ||
      destination.pathname !== current.pathname ||
      (destination.searchParams.get('tenant') ?? tenantAlias) !==
        (current.searchParams.get('tenant') ?? tenantAlias)
    )
      return false;
    // #1158 U2: the v3 shell writes routes; a panel opens over the view the user is on
    if (nav.version === 'v3') {
      if (destination.hash === MORE_ROUTE) {
        setMoreOpen(true);
        return true;
      }
      const route = parseWorkspaceRoute(destination);
      setMoreOpen(false);
      navigateWorkspaceRoute(
        route.panel ? { view: parseWorkspaceRoute(current).view, panel: route.panel } : route,
      );
      return true;
    }
    // #1158 the supervisor view and the agent view share this document
    if (isWorkspaceViewSwitch(current, destination)) {
      navigateWorkspace(`${destination.pathname}${destination.search}`);
      return true;
    }
    if (parseWorkspaceRoute(destination).panel) {
      window.location.hash = destination.hash;
      return true;
    }
    if (
      (chatSelected || phoneSelected) &&
      !standalone &&
      !destination.hash &&
      destination.searchParams.get('view') === current.searchParams.get('view')
    ) {
      window.location.hash = '';
      return true;
    }
    return false;
  };
  const v3 = nav.version === 'v3';
  const chatBadge = areas?.find((area) => area.id === 'internal-chat')?.badge;
  // #1187 U7.1: "More" lists the areas of the management center, by the names its own menu uses; a page of this app
  // that has no other button stays in the list
  const managementHome = v3 ? nav.management[0] : undefined;
  const hasManagement = v3 && nav.management.length > 0;
  const moreSections = (sections: readonly ShellAreaSection[]): readonly ShellAreaSection[] => [
    ...sections
      .map((section) => ({ ...section, items: section.items.filter((item) => !item.external) }))
      .filter((section) => section.items.length > 0),
    {
      id: 'management',
      label: t('shell.managementCenter'),
      items: nav.management.map((area) => ({
        id: `area-${area.id}`,
        label: area.label,
        href: area.href,
        external: area.external,
        ...(area.hostApp ? { hostApp: area.hostApp } : {}),
      })),
    },
  ];
  // #1158 U2 (v3): five rail buttons; "More" opens its menu in place instead of leaving the page
  const railAreas = v3
    ? nav.rail.map((area) =>
        area.id === 'more'
          ? {
              ...area,
              href: `${window.location.pathname}${window.location.search}${MORE_ROUTE}`,
              external: false,
              hostApp: undefined,
              ...(hasManagement ? { sections: moreSections(area.sections) } : {}),
            }
          : area.id === 'chat' && chatBadge
            ? { ...area, badge: chatBadge }
            : area,
      )
    : areas;
  // #1158 U2: the agent's own pages (callbacks, preview dialling, shifts) follow "My work" in its menu
  const workPageHref = (id: string) =>
    workspaceRouteUrl(new URL(window.location.href), { view: 'agent', page: id });
  /** where a shift page opens: the Agent's under `#/work`, the Supervisor's under `#/team` */
  const shiftPageRoute = (id: ShiftPageId) =>
    workspaceRouteUrl(new URL(window.location.href), {
      view: shiftAreaOf(id) === 'team' ? 'supervisor' : 'agent',
      page: id,
    });
  // #1184 U4: the shift's pages open here (`#/work/<id>`) instead of the management tab
  const inShellAreas = v3
    ? railAreas?.map((area) => ({
        ...area,
        sections: area.sections.map((section) => ({
          ...section,
          items: section.items.map((item) =>
            inShell(item.id)
              ? { ...item, href: shiftPageRoute(item.id), external: false, hostApp: undefined }
              : item,
          ),
        })),
      }))
    : railAreas;
  const withWorkPages = inShellAreas?.map((area) =>
    area.id === 'work' && workPages.length > 0
      ? {
          ...area,
          sections: area.sections.map((section) => {
            const at = section.items.findIndex((item) => item.id === 'agent-workspace') + 1;
            if (at === 0) return section;
            const pages = workPages.map((page): MenuItem => ({
              id: `work-${page.id}`,
              label: page.label,
              href: workPageHref(page.id),
              external: false,
              count: page.count,
              countLabel: page.countLabel,
            }));
            const items: readonly MenuItem[] = [
              ...section.items.slice(0, at),
              ...pages,
              ...section.items.slice(at),
            ];
            return { ...section, items };
          }),
        }
      : area,
  );
  // #1187 U7.2: every page of this app's menus, then the management center's, as the menus name them
  const menuSearch = v3
    ? [
        ...menuSearchItems(
          (withWorkPages ?? []).map((area) =>
            area.id === 'more' && hasManagement
              ? { ...area, sections: area.sections.filter(({ id }) => id !== 'management') }
              : area,
          ),
          { onSelect: (item) => () => void onNavigate(item.href) },
        ),
        ...menuSearchItems(nav.management, { prefix: t('shell.managementCenter') }),
      ]
    : undefined;
  // #1164: a Phone-only employee is always on Phone, whatever the route says
  const currentRail = moreOpen ? 'more' : appId === 'phone' ? 'phone' : railOf(route);
  const menuArea = v3
    ? (withWorkPages?.find((area) => area.id === currentRail) ?? withWorkPages?.[0])
    : undefined;
  const currentItemId = {
    work: shiftPage
      ? shiftPage
      : route.page && workPages.some((page) => page.id === route.page)
        ? `work-${route.page}`
        : 'agent-workspace',
    team: shiftPage ?? 'supervisor-workspace',
    chat: 'internal-chat',
    phone: 'phone',
    more: undefined,
  }[currentRail];
  const currentPage = shiftPage
    ? nav.apps.find((app) => app.id === shiftPage)
    : currentRail === 'work'
      ? workPages.find((page) => page.id === route.page)
      : undefined;
  const subNav = menuArea ? (
    <SubNav
      title={menuArea.label}
      sections={menuArea.sections.map((section) => ({
        id: section.id,
        ...(section.id === 'management' ? { label: section.label } : {}),
        items: section.items.map((item) => ({
          ...(section.id === 'management' ? { markExternal: item.external } : {}),
          id: item.pageId ? `${item.id}:${item.pageId}` : item.id,
          label: item.label,
          href: item.href,
          icon: item.id,
          external: item.external,
          ...((item as MenuItem).count
            ? {
                count: (item as MenuItem).count,
                countLabel: (item as MenuItem).countLabel,
                countTone: 'attention' as const,
              }
            : {}),
          ...(item.hostApp ? { hostApp: item.hostApp } : {}),
          ...(item.external ? {} : { onSelect: () => void onNavigate(item.href) }),
        })),
      }))}
      currentItemId={currentItemId}
      collapsed={menuCollapsed}
      onCollapsedChange={(collapsed) => {
        setMenuPreference(collapsed ? 'collapsed' : 'open');
        try {
          window.localStorage.setItem(MENU_STORAGE, collapsed ? 'collapsed' : 'open');
        } catch {
          // the choice lasts for this page load only
        }
      }}
      footer={
        <>
          <div ref={setStatusSlot} className="aw-shell-status-slot" />
          <div ref={setSoftphoneSlot} className="aw-shell-softphone-slot" />
        </>
      }
    />
  ) : undefined;
  // #1158 U2 (v3): work in hand while another page is open — a way back on top of the content
  const liveStrip =
    v3 && workInHand && (route.view === 'supervisor' || route.panel === 'phone' || shiftPage) ? (
      <LiveCallStrip
        title={workspaceText('shellV3.workInHand')}
        actionLabel={workspaceText('shellV3.backToWork')}
        onAction={() => navigateWorkspaceRoute({ view: 'agent' })}
      />
    ) : // #1184 U4.1 (ADR-026 point 5): a new build waits for the Agent — never offered while work is in hand
    v3 && newBuild && !workInHand ? (
      <LiveCallStrip
        tone="info"
        title={workspaceText('shellV3.newVersion.title')}
        detail={workspaceText('shellV3.newVersion.detail')}
        actionLabel={workspaceText('shellV3.newVersion.reload')}
        onAction={() => window.location.reload()}
      />
    ) : undefined;
  // #1187 U7.3 (ADR-026 point 4): shown during work too — it never leaves the page
  const sessionStrip =
    v3 &&
    sessionEnding &&
    (acknowledgedEnd === undefined || wasSessionExtended(acknowledgedEnd, sessionEnding.endsAt)) ? (
      <LiveCallStrip
        tone="attention"
        busy={renewing}
        title={workspaceText('shellV3.sessionEnding.title', {
          time: formatters.time(sessionEnding.endsAt),
        })}
        detail={workspaceText(
          sessionEnding.renew
            ? renewing
              ? 'shellV3.sessionEnding.renewingDetail'
              : 'shellV3.sessionEnding.renewDetail'
            : 'shellV3.sessionEnding.waitDetail',
        )}
        actionLabel={workspaceText(
          sessionEnding.renew
            ? renewing
              ? 'shellV3.sessionEnding.renewing'
              : 'shellV3.sessionEnding.renew'
            : 'shellV3.sessionEnding.acknowledge',
        )}
        onAction={() => void onSessionAction(sessionEnding)}
      />
    ) : undefined;
  return (
    <>
      <ShellFrame
        apps={nav.apps}
        groups={nav.groups}
        pinnedIds={nav.pinnedIds}
        maxPins={nav.maxPins}
        onTogglePin={nav.togglePin}
        currentAppId={showChat ? 'internal-chat' : showPhone ? 'phone' : appId}
        onNavigate={onNavigate}
        areas={railAreas}
        currentAreaId={v3 ? currentRail : undefined}
        subNav={subNav}
        menuSearch={menuSearch}
        topBarActions={
          hasManagement && managementHome ? (
            <TopBarLinks
              label={t('shell.otherApp')}
              markExternal
              apps={[
                {
                  id: 'management-center',
                  groupId: 'settings',
                  label: t('shell.managementCenter'),
                  href: managementHome.href,
                  external: managementHome.external,
                  ...(managementHome.hostApp ? { hostApp: managementHome.hostApp } : {}),
                },
              ]}
            />
          ) : undefined
        }
        liveStrip={
          sessionStrip ? (
            <>
              {liveStrip}
              {sessionStrip}
            </>
          ) : (
            liveStrip
          )
        }
        brand={
          <>
            <img src="/d-contact-icon-64.png" alt="" width={24} height={24} />
            <span>{t('shell.brand')}</span>
          </>
        }
        breadcrumb={[
          t('navigation.groups.live'),
          showChat
            ? t('navigation.apps.internalChat')
            : showPhone
              ? t('navigation.apps.phone')
              : appId === 'agent-workspace'
                ? t('navigation.apps.agentWorkspace')
                : t('navigation.apps.supervisorWorkspace'),
          // #1158 U2 (v3): a work menu page (callbacks, preview, shifts) is the last step of the trail
          ...(v3 && (!away || shiftPage) && currentPage ? [currentPage.label] : []),
        ]}
        language={locale}
        onLanguageChange={(next) => {
          void setLocale(next).catch(() =>
            toastQueue.add(
              { title: t('language.saveFailed'), tone: 'attention' },
              { timeout: 6000 },
            ),
          );
        }}
        user={
          account
            ? {
                user: account.user,
                // AC5 (#598): my account lives in Console — its window, so Workspace is not remounted (ADR-041)
                ...(consoleAccountHref
                  ? { accountLink: { href: consoleAccountHref, hostApp: 'console' as const } }
                  : {}),
                // #588: a failed redirect to sign out must tell the user, not fail silently
                onSignOut: () =>
                  account.onSignOut().catch(() => {
                    toastQueue.add(
                      { title: t('shell.signOutFailed'), tone: 'attention' },
                      { timeout: 6000 },
                    );
                  }),
                signOutConfirm: workInHand
                  ? {
                      title: t('shell.signOutConfirm.title'),
                      description: t('shell.signOutConfirm.description'),
                      confirmLabel: t('shell.signOutConfirm.confirm'),
                    }
                  : undefined,
              }
            : undefined
        }
      >
        {content}
      </ShellFrame>
      <ToastRegion />
    </>
  );
}
