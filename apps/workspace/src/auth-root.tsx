import { connectDPhoneExtension, DPhoneExtensionTransport } from './dphone/extension-transport.js';
import {
  phoneControlModeFor,
  resolvePhoneControlMode,
  type WorkspacePhoneControlMode,
} from './external-phone-control.js';
import { PhoneControlQuestion } from './phone-control-question.js';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { AuthProvider, useAuth } from 'react-oidc-context';
import { SessionLocaleProvider } from '@d-contact/i18n/react';
import { Button, shellUserFromClaims } from '@d-contact/ui-react';
import { appI18n } from './i18n/index.js';
import { WorkspaceShell, type SessionRenewal } from './shell/workspace-shell.js';
import { RenewalIncomplete, renewInPopup, type RenewSession } from './session-renewal.js';
import { sessionEndsAt, useSessionEnding, wasSessionExtended } from './session-expiry.js';
import { createAgentWorkspaceApi } from './agent-api.js';
import {
  createOidcSettings,
  accessTokenRealmRoles,
  resolveAuthorizedWorkspaceView,
  resolveTenantAlias,
  workspaceReturnUrl,
  workspaceCallbackUrl,
  workspaceIdentityKey,
  shouldRestoreWorkspaceSession,
  rememberSilentRestore,
  consumeSilentRestore,
  rememberWorkspaceSignOut,
  clearWorkspaceSignOut,
  isOidcCallback,
} from './auth-session.js';
import { SipJsBrowserTransport } from './dphone/sip-js-transport.js';
import { devicePreferences } from './device-preferences.js';
import { BrowserDphone } from './dphone/dphone.js';
import { createSupervisorWorkspaceApi } from './supervisor-api.js';
import { SupervisorWorkspace } from './supervisor-workspace.js';
import { WorkspaceApp, type DphoneFactory } from './workspace-app.js';
import { createWorkSessionApi } from './work-session.js';
import { WrapupRuntime } from './wrapup-runtime.js';
import { UserManager, type UserManagerSettings } from 'oidc-client-ts';
import { mobileSetupFrom } from './devices/mobile-setup.js';
import {
  isWorkspaceViewSwitch,
  parseWorkspaceRoute,
  workspaceRouteUrl,
  navigateWorkspaceView,
  useWorkspaceLocation,
} from './workspace-location.js';

const showAgentView = () => navigateWorkspaceView('agent');

/** for a system without Device Hub; with one, its controls are used (#1186) */
const builtPhoneControlMode = resolvePhoneControlMode(import.meta.env.VITE_SOFTPHONE_CONTROL);

interface BootRestore {
  /** this load may restore SSO with prompt=none */
  eligible: boolean;
  /** this load is the identity provider refusing a silent restore: show the sign-in card, return here */
  refusedReturn?: string;
}
let bootRestore: BootRestore | undefined;
/** #1158 read once per document (not per render: StrictMode renders twice and the mark is consumed) */
function readBootRestore(): BootRestore {
  if (bootRestore) return bootRestore;
  const location = new URL(window.location.href);
  const storage = window.sessionStorage;
  const returned = consumeSilentRestore(storage);
  bootRestore = {
    eligible: shouldRestoreWorkspaceSession(location, storage, window.self !== window.top),
    // same origin and tenant rules as a normal callback
    refusedReturn:
      isOidcCallback(location) && location.searchParams.has('error') && returned
        ? workspaceCallbackUrl(location, returned)
        : undefined,
  };
  return bootRestore;
}

const createProductionDphone: DphoneFactory = (remoteAudio, callbacks) =>
  new BrowserDphone(
    builtPhoneControlMode === 'chrome-extension'
      ? new DPhoneExtensionTransport(
          () => connectDPhoneExtension(import.meta.env.VITE_D_PHONE_EXTENSION_ID),
          callbacks,
        )
      : new SipJsBrowserTransport(remoteAudio, callbacks, () => devicePreferences.devices()),
  );

export function AuthenticatedWorkspace({
  apiBaseUrl,
  tenantAlias,
  createDphone = createProductionDphone,
  restoreSession = true,
  renewSession,
}: AuthenticatedWorkspaceProps) {
  const auth = useAuth();
  const { t } = useTranslation('workspace');
  const [boot] = useState(() => (restoreSession ? readBootRestore() : { eligible: false }));
  const restoreAttempted = useRef(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  // #1158 the agent and supervisor views switch in place; each mounts on first visit and then stays mounted
  const href = useWorkspaceLocation();
  const agentVisited = useRef(false);
  const supervisorVisited = useRef(false);
  // #588: only a re-render when it changes — WorkspaceShell/WorkspaceApp stay at the same position so they do not remount (ADR-026)
  const openedDirectlyInChat = useRef<boolean | undefined>(undefined);
  const [workInHand, setWorkInHand] = useState(false);
  const [popupPending, setPopupPending] = useState(false);
  const [popupFailed, setPopupFailed] = useState(false);
  const runtime = useMemo(() => new WrapupRuntime(), []);
  useSyncExternalStore(runtime.subscribe, runtime.version);
  const identity = auth.isAuthenticated
    ? workspaceIdentityKey(auth.user?.profile, auth.settings.authority, tenantAlias)
    : undefined;
  const owner = useRef<string | undefined>(undefined);
  const identityBlocked = useRef(false);
  if (!owner.current && identity) {
    owner.current = identity;
    runtime.setOwner(identity);
  }
  if (
    auth.isAuthenticated &&
    auth.user &&
    (!identity || identity !== owner.current) &&
    !identityBlocked.current
  ) {
    identityBlocked.current = true;
    runtime.clear();
  }
  if (identity && identity === owner.current && identityBlocked.current) {
    identityBlocked.current = false;
    runtime.setOwner(identity);
  }
  const accessToken = auth.user?.access_token;
  const authRevision = useRef({ token: accessToken, revision: 0 });
  if (authRevision.current.token !== accessToken) {
    authRevision.current = { token: accessToken, revision: authRevision.current.revision + 1 };
  }
  const latestToken = useRef(accessToken);
  latestToken.current =
    auth.isAuthenticated && !auth.error && !identityBlocked.current && identity
      ? accessToken
      : undefined;
  const readToken = useMemo(() => () => latestToken.current, []);
  // #1186: undefined until the server has answered, and then never changes while the page is open
  const [phoneControlMode, setPhoneControlMode] = useState<WorkspacePhoneControlMode | undefined>(
    builtPhoneControlMode === 'device-hub' || builtPhoneControlMode === 'external-simulator'
      ? builtPhoneControlMode
      : undefined,
  );
  const retainedUser = useRef<typeof auth.user>(undefined);
  if (identity && !identityBlocked.current && auth.user) retainedUser.current = auth.user;
  const user = retainedUser.current;
  // #1187 U7.3: only while signed in as the owner — after the end the sign-in notice below takes over
  const sessionEnding = useSessionEnding(
    latestToken.current ? auth.user?.refresh_token : undefined,
  );
  const phone = useRef<BrowserDphone | undefined>(undefined);
  const createPhone = useMemo<DphoneFactory>(
    () => (audio, callbacks) => {
      const instance = createDphone(audio, callbacks);
      phone.current = instance;
      return instance;
    },
    [createDphone],
  );
  const warning = t('recovery.discard');
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!runtime.hasUnsavedWork()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const navigate = (event: MouseEvent) => {
      if (
        !runtime.hasUnsavedWork() ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target = event.target;
      const anchor = target instanceof Element ? target.closest('a[href]') : null;
      if (
        !(anchor instanceof HTMLAnchorElement) ||
        // #1158 another window (the named Console window, a new tab) leaves this document alone
        (anchor.target !== '' && anchor.target !== '_self') ||
        anchor.hasAttribute('download')
      )
        return;
      const destination = new URL(anchor.href);
      // #1158 switching to/from the supervisor view keeps this document, so nothing is lost
      if (isWorkspaceViewSwitch(new URL(window.location.href), destination)) return;
      if (
        destination.pathname === window.location.pathname &&
        destination.search === window.location.search
      )
        return;
      if (
        destination.origin === window.location.origin &&
        destination.pathname === window.location.pathname &&
        parseWorkspaceRoute(destination).panel !== undefined &&
        destination.searchParams.get('tenant') ===
          new URL(window.location.href).searchParams.get('tenant')
      )
        return;
      if (!window.confirm(warning)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', navigate, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', navigate, true);
    };
  }, [runtime, warning]);
  const agentApi = useMemo(
    () =>
      createAgentWorkspaceApi({
        baseUrl: apiBaseUrl,
        accessToken: readToken,
      }),
    [readToken, apiBaseUrl],
  );
  // E1.12: work-session lease — #583: enforced for every tenant (SIP needs a lease)
  const workSession = useMemo(
    () =>
      createWorkSessionApi({
        baseUrl: apiBaseUrl,
        accessToken: readToken,
      }),
    [readToken, apiBaseUrl],
  );
  const supervisorApi = useMemo(
    () =>
      createSupervisorWorkspaceApi({
        baseUrl: apiBaseUrl,
        accessToken: readToken,
      }),
    [readToken, apiBaseUrl],
  );

  // #1158 (ADR-041): restore SSO instead of asking; the answer comes back through the normal callback
  const hasUser = Boolean(user);
  useEffect(() => {
    if (hasUser || auth.isLoading || auth.activeNavigator || auth.error) return;
    if (!boot.eligible || restoreAttempted.current) return;
    restoreAttempted.current = true;
    const destination = workspaceReturnUrl(new URL(window.location.href));
    rememberSilentRestore(window.sessionStorage, destination);
    // react-oidc-context reports a failed redirect through auth.error (the promise resolves), see the effect below
    void auth.signinRedirect({ prompt: 'none', redirectMethod: 'replace', state: destination });
  }, [hasUser, auth.isLoading, auth.activeNavigator, auth.error, auth.signinRedirect, boot]);
  useEffect(() => {
    if (!auth.error || !restoreAttempted.current || restoreFailed) return;
    consumeSilentRestore(window.sessionStorage);
    setRestoreFailed(true);
  }, [auth.error, restoreFailed]);
  // a refused restore lands on the bare callback URL: put the page the user opened back.
  // This child effect runs before AuthProvider's (parent) effect reads the URL, so the provider sees no
  // error=login_required and simply finds no user; the state entry it left expires on its own.
  useEffect(() => {
    if (boot.refusedReturn) window.history.replaceState({}, document.title, boot.refusedReturn);
  }, [boot]);
  useEffect(() => {
    if (hasUser) clearWorkspaceSignOut(window.sessionStorage);
  }, [hasUser]);
  const signInInteractive = () => {
    clearWorkspaceSignOut(window.sessionStorage);
    void auth.signinRedirect({ state: workspaceReturnUrl(new URL(window.location.href)) });
  };
  const restoring =
    !user && boot.eligible && !restoreFailed && !auth.error && !restoreAttempted.current;

  if (!user && (auth.activeNavigator === 'signinRedirect' || auth.isLoading || restoring)) {
    return <AuthStatus title={t('auth.signingIn.title')} detail={t('auth.signingIn.detail')} />;
  }
  if (auth.activeNavigator === 'signoutRedirect') {
    return <AuthStatus title={t('auth.signingOut.title')} detail={t('auth.signingOut.detail')} />;
  }
  if (!user && auth.error && !boot.refusedReturn) {
    return (
      <AuthStatus
        title={t('auth.signInFailed.title')}
        detail={t('auth.signInFailed.detail')}
        actionLabel={t('auth.signInFailed.action')}
        onAction={signInInteractive}
      />
    );
  }
  if (!user) {
    return (
      <AuthStatus
        title={t('auth.signIn.title')}
        detail={t('auth.signIn.detail', { tenant: tenantAlias })}
        actionLabel={t('auth.signIn.action')}
        onAction={signInInteractive}
      />
    );
  }

  let workspaceLocation = new URL(href);
  const route = parseWorkspaceRoute(workspaceLocation);
  // Read the initial destination after OIDC restores the return URL.
  openedDirectlyInChat.current ??= route.panel === 'chat';
  // #1158 once the agent view is live, #chat is the chat panel over it (the chat-only tree would unmount the live work)
  if (!openedDirectlyInChat.current || agentVisited.current)
    workspaceLocation = new URL(workspaceRouteUrl(workspaceLocation, { view: route.view }), href);
  const resolvedView = resolveAuthorizedWorkspaceView(
    workspaceLocation,
    user.profile,
    user.access_token,
  );
  // a forbidden switch after the agent view is live keeps the live work on screen instead of a card
  const view = resolvedView === 'forbidden' && agentVisited.current ? 'agent' : resolvedView;
  // #1158 U2: the URL must not keep saying "supervisor" while the agent's work is on screen
  if (resolvedView === 'forbidden' && view === 'agent')
    window.history.replaceState(
      window.history.state,
      '',
      workspaceRouteUrl(new URL(window.location.href), { view: 'agent' }),
    );
  if (resolvedView === 'forbidden' && view === 'agent')
    queueMicrotask(() => window.dispatchEvent(new PopStateEvent('popstate')));
  if (view === 'forbidden') {
    return (
      <AuthStatus
        title={t('auth.supervisorForbidden.title')}
        detail={t('auth.supervisorForbidden.detail')}
        actionLabel={t('auth.supervisorForbidden.action')}
        onAction={() => {
          // #1158 U2: a `#/team/...` route also means the supervisor view, so go to the agent route
          window.location.assign(
            workspaceRouteUrl(new URL(window.location.href), { view: 'agent' }),
          );
        }}
      />
    );
  }
  const signOut = () => {
    if ((runtime.hasUnsavedWork() || workInHand) && !window.confirm(warning)) return;
    rememberWorkspaceSignOut(window.sessionStorage);
    void auth.signoutRedirect();
  };
  const signInAgain = async () => {
    setPopupPending(true);
    setPopupFailed(false);
    try {
      const restored = await auth.signinPopup({
        popupAbortOnClose: true,
        nonce: crypto.randomUUID(),
        state: workspaceReturnUrl(new URL(window.location.href)),
      });
      if (!restored) setPopupFailed(true);
    } catch {
      setPopupFailed(true);
    } finally {
      setPopupPending(false);
    }
  };
  const renew = async (): Promise<SessionRenewal> => {
    try {
      const renewed = await renewSession?.(workspaceReturnUrl(new URL(window.location.href)));
      // someone else signed in: the sign-in notice says so, nothing was renewed
      if (
        renewed &&
        workspaceIdentityKey(renewed.profile, auth.settings.authority, tenantAlias) !==
          owner.current
      )
        return { status: 'otherUser' };
      const endsAt = sessionEndsAt(renewed?.refresh_token, Date.now());
      return endsAt !== undefined && wasSessionExtended(sessionEnding, endsAt)
        ? { status: 'renewed', endsAt }
        : { status: 'unchanged' };
    } catch (error) {
      return { status: error instanceof RenewalIncomplete ? 'incomplete' : 'failed' };
    }
  };
  const shellProps = {
    sessionEnding:
      sessionEnding === undefined
        ? undefined
        : { endsAt: sessionEnding, renew: renewSession ? renew : undefined },
    apiBaseUrl,
    accessToken: readToken,
    tenantAlias,
    account: {
      user: shellUserFromClaims(
        { ...user.profile, realm_access: { roles: accessTokenRealmRoles(user.access_token) } },
        tenantAlias,
      ),
      onSignOut: () => {
        rememberWorkspaceSignOut(window.sessionStorage);
        return auth.signoutRedirect();
      },
    },
    // #1184 U4: who the shift's pages are for — a label only; the API decides what each one sees
    viewer:
      owner.current && typeof user.profile.dc_user_id === 'string'
        ? {
            identityKey: owner.current,
            userId: user.profile.dc_user_id,
            roles: accessTokenRealmRoles(user.access_token),
          }
        : undefined,
  } as const;
  // the sign-in ended or changed hands: every view offers the way back, not only the agent's (#1187 U7.3)
  const signInNotice =
    !auth.isAuthenticated || auth.error || identityBlocked.current ? (
      <section role="status" className="aw-panel">
        <p>{t(identityBlocked.current ? 'recovery.identityChanged' : 'recovery.authRequired')}</p>
        {popupFailed ? <p role="alert">{t('recovery.popupFailed')}</p> : null}
        <Button isDisabled={popupPending} onPress={() => void signInAgain()}>
          {t('recovery.signIn')}
        </Button>
        {identityBlocked.current ? (
          <Button onPress={() => void phone.current?.hangup()}>{t('recovery.endCall')}</Button>
        ) : null}
      </section>
    ) : null;
  if (view === 'chat') {
    return (
      <>
        {signInNotice}
        <div hidden={identityBlocked.current}>
          <WorkspaceShell {...shellProps} appId="internal-chat">
            {null}
          </WorkspaceShell>
        </div>
      </>
    );
  }
  // #1164: a Phone-only employee has no customer work, so Phone is the whole Workspace
  if (view === 'phone') {
    return (
      <>
        {signInNotice}
        <div hidden={identityBlocked.current}>
          <WorkspaceShell {...shellProps} appId="phone">
            {null}
          </WorkspaceShell>
        </div>
      </>
    );
  }
  const supervisorShown = view === 'supervisor';
  if (supervisorShown) supervisorVisited.current = true;
  else agentVisited.current = true;

  return (
    <>
      {signInNotice}
      <div hidden={identityBlocked.current}>
        <WorkspaceShell
          {...shellProps}
          appId={supervisorShown ? 'supervisor-workspace' : 'agent-workspace'}
          workInHand={workInHand || runtime.hasUnsavedWork()}
        >
          {agentVisited.current && !phoneControlMode ? (
            <div style={{ display: supervisorShown ? 'none' : 'contents' }}>
              <PhoneControlQuestion
                apiBaseUrl={apiBaseUrl}
                accessToken={readToken}
                signedIn={latestToken.current !== undefined}
                onAnswer={(deviceHub) =>
                  setPhoneControlMode(phoneControlModeFor(builtPhoneControlMode, deviceHub))
                }
              />
            </div>
          ) : null}
          {agentVisited.current && phoneControlMode ? (
            <div style={{ display: supervisorShown ? 'none' : 'contents' }}>
              <WorkspaceApp
                phoneControlMode={phoneControlMode}
                api={agentApi}
                tenantLabel={tenantAlias}
                onSignOut={signOut}
                createDphone={createPhone}
                hidden={supervisorShown}
                onRingingWhileHidden={showAgentView}
                workSession={workSession}
                onWorkInHandChange={setWorkInHand}
                sessionReady={
                  auth.isAuthenticated &&
                  Boolean(identity) &&
                  !auth.error &&
                  !auth.isLoading &&
                  !identityBlocked.current
                }
                wrapupRuntime={runtime}
                identityKey={owner.current}
                recoveryRevision={authRevision.current.revision}
                mobileSetup={
                  phoneControlMode === 'device-hub'
                    ? mobileSetupFrom({
                        // an empty API base means the API is served from this origin (UAT/Solo behind the proxy)
                        apiUrl:
                          (import.meta.env.VITE_DPHONE_MOBILE_API_URL as string | undefined) ||
                          (import.meta.env.VITE_API_BASE_URL as string | undefined) ||
                          window.location.origin,
                        oidcIssuer:
                          (import.meta.env.VITE_DPHONE_MOBILE_ISSUER as string | undefined) ??
                          (import.meta.env.VITE_KC_ISSUER as string | undefined),
                        oidcClientId:
                          (import.meta.env.VITE_DPHONE_MOBILE_CLIENT_ID as string | undefined) ??
                          'dphone-mobile',
                        username:
                          typeof user.profile.preferred_username === 'string'
                            ? user.profile.preferred_username
                            : undefined,
                      })
                    : undefined
                }
              />
            </div>
          ) : null}
          {supervisorVisited.current ? (
            <div style={{ display: supervisorShown ? 'contents' : 'none' }}>
              <SupervisorWorkspace
                api={supervisorApi}
                tenantLabel={tenantAlias}
                onSignOut={signOut}
                active={supervisorShown}
              />
            </div>
          ) : null}
        </WorkspaceShell>
      </div>
    </>
  );
}

/**
 * #1158 a window opened from Console keeps Console as its opener (named-window reuse needs it), so a callback in
 * that window is not a popup callback: only our own sign-in popup has an opener on this origin
 */
function hasSameOriginOpener(): boolean {
  const opener = window.opener as Window | null;
  if (!opener) return false;
  try {
    return opener.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

interface AuthenticatedWorkspaceProps {
  apiBaseUrl: string;
  tenantAlias: string;
  createDphone?: DphoneFactory;
  /** #1158 restore SSO with prompt=none at boot; off in the fixture harness, which has no identity provider */
  restoreSession?: boolean;
  /**
   * #1187 U7.3: signs in again in a popup. Goes to the UserManager directly: through `useAuth` a closed popup would
   * become `auth.error` and stop the work in hand although the current sign-in is still good.
   */
  renewSession?: RenewSession;
}

export function WorkspacePopupCallback({ settings }: { settings: UserManagerSettings }) {
  const { t } = useTranslation('workspace');
  const [manager] = useState(() => new UserManager(settings));
  const [failed, setFailed] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void manager.signinPopupCallback().catch(() => setFailed(true));
  }, [manager]);
  return failed ? (
    <AuthStatus title={t('recovery.callbackFailed')} detail={t('recovery.callbackClose')} />
  ) : null;
}

interface AuthStatusProps {
  title: string;
  detail: string;
  actionLabel?: string;
  onAction?: () => void;
}

// Brand monogram, not translatable text
const AUTH_MARK = 'D';

function AuthStatus({ title, detail, actionLabel, onAction }: AuthStatusProps) {
  return (
    <main className="auth-page">
      <section className="auth-card" aria-live="polite">
        <div className="auth-mark" aria-hidden="true">
          {AUTH_MARK}
        </div>
        <h1>{title}</h1>
        <p>{detail}</p>
        {actionLabel && onAction ? (
          <button type="button" className="primary-action" onClick={onAction}>
            {actionLabel}
          </button>
        ) : null}
      </section>
    </main>
  );
}

export function WorkspaceAuthRoot() {
  const { t } = useTranslation('workspace');
  const issuer = import.meta.env.VITE_KC_ISSUER as string | undefined;
  const clientId = import.meta.env.VITE_KC_CLIENT_ID as string | undefined;
  const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';
  let tenantAlias: string;
  try {
    tenantAlias = resolveTenantAlias(new URL(window.location.href));
  } catch {
    return (
      <AuthStatus title={t('auth.tenantMissing.title')} detail={t('auth.tenantMissing.detail')} />
    );
  }
  if (!issuer || !clientId) {
    return <AuthStatus title={t('auth.idpMissing.title')} detail={t('auth.idpMissing.detail')} />;
  }

  const settings = createOidcSettings({
    issuer,
    clientId,
    origin: window.location.origin,
    tenantAlias,
    stateStorage: window.sessionStorage,
  });
  if (hasSameOriginOpener() && new URL(window.location.href).searchParams.has('state')) {
    return <WorkspacePopupCallback settings={settings} />;
  }
  return (
    <WorkspaceSession
      settings={settings}
      apiBaseUrl={apiBaseUrl}
      tenantAlias={tenantAlias}
      issuer={issuer}
    />
  );
}

/** needs `dc-reauth-renews-session` in the realm's browser flow (docs/plans/unified-shell-work-plan.md U7) */
const sessionRenewalEnabled = import.meta.env.VITE_SESSION_RENEWAL === 'on';

function WorkspaceSession({
  settings,
  apiBaseUrl,
  tenantAlias,
  issuer,
}: {
  settings: UserManagerSettings;
  apiBaseUrl: string;
  tenantAlias: string;
  issuer: string;
}) {
  const [manager] = useState(() => new UserManager(settings));
  const renewSession = useMemo(
    () => (sessionRenewalEnabled ? renewInPopup(manager) : undefined),
    [manager],
  );
  return (
    <AuthProvider
      userManager={manager}
      onSigninCallback={(user) => {
        const cleanUrl = workspaceCallbackUrl(new URL(window.location.href), user?.state);
        window.history.replaceState({}, document.title, cleanUrl);
      }}
    >
      <WorkspaceLocale apiBaseUrl={apiBaseUrl} issuer={issuer}>
        <AuthenticatedWorkspace
          apiBaseUrl={apiBaseUrl}
          tenantAlias={tenantAlias}
          renewSession={renewSession}
        />
      </WorkspaceLocale>
    </AuthProvider>
  );
}

/**
 * D1.11 (#450): language/timezone in order user → tenant → browser → th
 * the provider stays at the same place in the tree always (with/without a session) — so Workspace does not remount when the token arrives
 * or when the language switches, which would cut the WebRTC/WS of a call in progress (ADR-026)
 */
function WorkspaceLocale({
  apiBaseUrl,
  issuer,
  children,
}: {
  apiBaseUrl: string;
  issuer: string;
  children: ReactNode;
}) {
  const auth = useAuth();
  const accessToken = auth.isAuthenticated ? auth.user?.access_token : undefined;
  const session = accessToken
    ? { claims: auth.user?.profile, accessToken, apiBaseUrl, issuer }
    : undefined;
  return (
    <SessionLocaleProvider i18n={appI18n} session={session}>
      {children}
    </SessionLocaleProvider>
  );
}
